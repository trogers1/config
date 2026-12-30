import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { SandboxSpec } from "../core.lib";
import { createSandboxedLocalOperations } from "./operations";
import {
  startSandboxViolationMonitor,
  type SandboxViolationMonitor,
} from "./violations";
import type {
  SandboxBackend,
  SandboxBackendProbe,
  PreparedSandbox,
} from "./types";

/**
 * The sandbox runtime owns the platform-specific Seatbelt/bubblewrap adapter,
 * including its network proxy lifecycle. Keep it behind this boundary so the
 * policy compiler and extension never depend on runtime-specific types.
 */
// See https://github.com/anthropic-experimental/sandbox-runtime#security-limitations
// before forwarding enableWeakerNetworkIsolation to the runtime.
function toRuntimeConfig(spec: SandboxSpec): SandboxRuntimeConfig {
  // Sandboxed macOS Go clients require trustd to validate TLS. Network access
  // is therefore the single policy control for this relaxation (D32), so the
  // spec does not carry it.
  const enableWeakerNetworkIsolation = spec.network === "allow";
  const filesystem = {
    denyRead: spec.filesystem.readDenyRoots,
    allowRead: spec.filesystem.readAllowRoots,
    allowWrite: spec.filesystem.writeAllowRoots,
    denyWrite: spec.filesystem.writeDenyRoots,
  };
  if (spec.network === "allow") {
    // sandbox-runtime treats an omitted allowlist as unrestricted networking.
    // Its exported TypeScript type requires allowlist fields even though its
    // runtime API deliberately supports their absence for this posture.
    return {
      filesystem,
      network: { allowMachLookup: [...(spec.allowMachLookup ?? [])] },
      enableWeakerNetworkIsolation,
      allowAppleEvents: spec.allowAppleEvents,
    } as SandboxRuntimeConfig;
  }
  return {
    filesystem,
    enableWeakerNetworkIsolation,
    allowAppleEvents: spec.allowAppleEvents,
    network: {
      allowMachLookup: [...(spec.allowMachLookup ?? [])],
      allowedDomains: [],
      deniedDomains: ["*"],
      strictAllowlist: true,
      allowLocalBinding: spec.allowLocalBinding,
    },
  };
}

async function runtimeProbe(): Promise<SandboxBackendProbe> {
  if (!SandboxManager.isSupportedPlatform()) {
    return {
      supported: false,
      reason: "pi-guard sandbox backend is only available on macOS.",
    };
  }

  const dependencies = await SandboxManager.checkDependenciesAsync();
  if (dependencies.errors.length > 0) {
    return { supported: false, reason: dependencies.errors.join(" ") };
  }

  return { supported: true };
}

// SRT is process-global. Serialize lifecycle and execution so a profile switch
// cannot reset or reconfigure it underneath an in-flight Bash process.
let runtimeQueue: Promise<void> = Promise.resolve();

function withRuntimeLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = runtimeQueue.then(operation, operation);
  runtimeQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

// One kernel-log stream serves every prepared sandbox until disposal.
let violationMonitor: Promise<SandboxViolationMonitor> | undefined;

function stopViolationMonitor(): Promise<void> {
  const monitor = violationMonitor;
  violationMonitor = undefined;
  return monitor?.then((started) => started.stop()) ?? Promise.resolve();
}

const backend: SandboxBackend = {
  probe(): Promise<SandboxBackendProbe> {
    return runtimeProbe();
  },

  async prepare(spec: SandboxSpec): Promise<PreparedSandbox> {
    const probe = await runtimeProbe();
    if (!probe.supported) {
      throw new Error(probe.reason ?? "Sandbox backend unavailable.");
    }

    await withRuntimeLock(async () => {
      await SandboxManager.initialize(toRuntimeConfig(spec));
    });
    const local = createSandboxedLocalOperations();
    violationMonitor ??= startSandboxViolationMonitor();
    const monitor = await violationMonitor;

    return {
      backend: "macos",
      report: {
        uncoveredRestrictions: [],
        waivedRestrictions: [],
        untranslatedAllows: [],
        noKernelMeaning: [],
      },
      operations: {
        exec(command, cwd, options) {
          return withRuntimeLock(async () => {
            const commandId = monitor.begin();
            const wrapped = await SandboxManager.wrapWithSandbox(
              command,
              undefined,
              undefined,
              options.signal,
              { commandId, commandText: command },
            );
            let result: Awaited<ReturnType<typeof local.exec>>;
            try {
              result = await local.exec(wrapped, cwd, options);
            } catch (error) {
              // An aborted or timed-out run reports through its error.
              await monitor.finish({ commandId, failed: false });
              throw error;
            } finally {
              SandboxManager.cleanupAfterCommand();
            }
            const denials = await monitor.finish({
              commandId,
              failed: result.exitCode !== 0,
            });
            if (denials) options.onData(Buffer.from(`\n${denials}\n`));
            return result;
          });
        },
      },
      denialSignatures: [/operation not permitted/i, /\bEPERM\b/],
      dispose: () =>
        withRuntimeLock(async () => {
          await stopViolationMonitor();
          await SandboxManager.reset();
        }),
    };
  },

  dispose(): Promise<void> {
    return withRuntimeLock(async () => {
      await stopViolationMonitor();
      await SandboxManager.reset();
    });
  },
};

export function getSandboxBackend(): SandboxBackend {
  return backend;
}
