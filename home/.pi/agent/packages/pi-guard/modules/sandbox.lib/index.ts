import { translateSessionSandbox, type CoverageReport } from "../core.lib";
import { getSandboxBackend } from "./backend";
import {
  currentUserTemporaryDirectory,
  ensureSandboxTemporaryDirectory,
} from "./temporaryDirectory";
import type { SandboxConfig } from "../policyHelpers";
import type { SandboxBackend, SandboxResolution, SandboxState } from "./types";

// The real sandbox-runtime backend: guard-sbpl's oracle prepares specs with it.
export { getSandboxBackend } from "./backend";
export type {
  PreparedSandbox,
  SandboxBackend,
  SandboxBackendProbe,
  SandboxResolution,
  SandboxState,
} from "./types";

const sandboxCache = new Map<string, SandboxResolution>();
let sandboxBackendOverride: SandboxBackend | undefined;
let lifecycleQueue: Promise<void> = Promise.resolve();

function withLifecycleLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = lifecycleQueue.then(operation, operation);
  lifecycleQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function setSandboxBackendForTesting(
  backend: SandboxBackend | undefined,
): void {
  sandboxBackendOverride = backend;
}

export function resolveSandbox(
  state: SandboxState,
): Promise<SandboxResolution> {
  return withLifecycleLock(() => resolveSandboxLocked(state));
}

async function resolveSandboxLocked(
  state: SandboxState,
): Promise<SandboxResolution> {
  if (state.configurationError) {
    return {
      kind: "unavailable",
      reason: state.configurationError,
      onUnavailable: "block",
    };
  }

  const session = translateSessionSandbox({
    profile: state.profile,
    resolvedProfile: state.resolvedProfile,
    startupCwd: state.startupCwd,
    home: state.home,
    guardPaths: state.guardPaths,
    subagentScopes: state.subagentScopes,
    resolveScratchDirectory: ensureSandboxTemporaryDirectory,
    resolveUserTemporaryDirectory: currentUserTemporaryDirectory,
  });
  if (session.kind === "none") return session;
  const { translation, onUnavailable, cacheKey } = session;
  const cached = sandboxCache.get(cacheKey);
  if (cached) return cached;

  const backend = sandboxBackendOverride ?? getSandboxBackend();
  const probe = await safeProbe(backend);
  if (!probe.supported) {
    const resolution = unavailableResolution({
      reason: probe.reason ?? "Sandbox backend unavailable.",
      report: translation.report,
      onUnavailable,
    });
    sandboxCache.set(cacheKey, resolution);
    return resolution;
  }

  if (translation.kind === "unavailable") {
    const resolution: SandboxResolution = {
      kind: "unavailable",
      reason: translation.reason,
      onUnavailable,
      report: translation.report,
    };
    sandboxCache.set(cacheKey, resolution);
    return resolution;
  }

  try {
    // SandboxManager is process-global, so only one prepared policy may be
    // resident at a time. Dispose any prior policy before initializing this
    // exact translated spec.
    await disposeCachedPreparations(backend);
    const prepared = await backend.prepare(translation.spec);
    const resolution: SandboxResolution = {
      kind: "active",
      spec: translation.spec,
      report: translation.report,
      prepared,
    };
    sandboxCache.set(cacheKey, resolution);
    return resolution;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const resolution = unavailableResolution({
      reason,
      report: translation.report,
      onUnavailable,
    });
    sandboxCache.set(cacheKey, resolution);
    return resolution;
  }
}

function unavailableResolution({
  reason,
  report,
  onUnavailable,
}: {
  reason: string;
  report: CoverageReport;
  onUnavailable: NonNullable<SandboxConfig["onUnavailable"]>;
}): SandboxResolution {
  return {
    kind: "unavailable",
    reason,
    onUnavailable,
    report,
  };
}

async function safeProbe(
  backend: SandboxBackend,
): Promise<{ supported: boolean; reason?: string }> {
  try {
    return await backend.probe();
  } catch (error) {
    return {
      supported: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function clearSandboxCaches(): Promise<void> {
  return withLifecycleLock(async () => {
    const backend = sandboxBackendOverride ?? getSandboxBackend();
    await disposeCachedPreparations(backend);
    sandboxCache.clear();
  });
}

async function disposeCachedPreparations(
  backend: SandboxBackend,
): Promise<void> {
  const prepared = new Set(
    [...sandboxCache.values()]
      .filter(
        (
          resolution,
        ): resolution is Extract<SandboxResolution, { kind: "active" }> =>
          resolution.kind === "active",
      )
      .map((resolution) => resolution.prepared),
  );
  sandboxCache.clear();
  await Promise.all(
    [...prepared].map(async (sandbox) => {
      await sandbox.dispose?.();
    }),
  );
  await backend.dispose();
}
