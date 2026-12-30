import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  guardExecBinaryPath,
  nativeRoot,
  peerIdentityAddonPath,
} from "../modules/nativeArtifacts";

// Build the guard-peer Node binding and the `guard-exec` binary in release and
// install them where modules/nativeArtifacts.ts says. The rest of the
// workspace is built and tested by `check:rust`. `guard-exec` is built without
// its `test-spec-file` feature (a plain `cargo build` never enables it), so
// the installed binary runs only specs redeemed from the daemon.

const manifestPath = path.join(nativeRoot, "Cargo.toml");
/**
 * Explicit, so a `CARGO_TARGET_DIR` or `build.target-dir` in the caller's
 * environment cannot move the artifacts away from where they are copied from.
 */
const targetDirectory = path.join(nativeRoot, "target");
const bindingPackage = "guard-peer-node";
const guardExecPackage = "guard-exec";
const releaseDirectory = path.join(targetDirectory, "release");
/** Cargo's macOS cdylib name for the `guard-peer-node` crate. */
const builtBinding = path.join(releaseDirectory, "libguard_peer_node.dylib");
const builtGuardExec = path.join(releaseDirectory, guardExecPackage);

class CargoBuildError extends Error {
  constructor({
    status,
    signal,
  }: {
    readonly status: number | null;
    readonly signal: NodeJS.Signals | null;
  }) {
    super(
      `cargo build failed with exit status ${status}${signal ? ` (signal ${signal})` : ""}`,
    );
    this.name = "CargoBuildError";
  }
}

function buildArtifacts({ manifest }: { readonly manifest: string }): void {
  const result = spawnSync(
    "cargo",
    [
      "build",
      "--release",
      "-p",
      bindingPackage,
      "-p",
      guardExecPackage,
      "--manifest-path",
      manifest,
      "--target-dir",
      targetDirectory,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new CargoBuildError({ status: result.status, signal: result.signal });
}

/**
 * Copy through a temporary file and rename, so a process that already loaded
 * or is running the previous artifact never sees a half-written file. The
 * copy keeps the source's mode, so an executable stays one.
 */
function installArtifact({
  source,
  destination,
}: {
  readonly source: string;
  readonly destination: string;
}): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    fs.copyFileSync(source, temporary);
    fs.renameSync(temporary, destination);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

buildArtifacts({ manifest: manifestPath });
installArtifact({
  source: builtBinding,
  destination: peerIdentityAddonPath,
});
installArtifact({ source: builtGuardExec, destination: guardExecBinaryPath });
