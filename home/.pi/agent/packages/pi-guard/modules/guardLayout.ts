import path from "node:path";

// The fixed layout of Guard's state tree (D26). The daemon and every adapter
// derive the same paths from one state root, so a socket path is never a
// configured value that can disagree with the layout.

const stateRootSegments = ["Library", "Application Support", "PiGuard"];

/** Each name inside the layout; the sockets live in `run/`. */
export const guardLayoutNames = {
  runDirectory: "run",
  requestSocket: "request.sock",
  adminSocket: "admin.sock",
  daemonConfig: "daemon.json",
  storeDirectory: "store",
  profilesFile: "profiles.jsonc",
  profilesBackup: "profiles.jsonc.bak",
  promptsDirectory: "prompts",
  stateDirectory: "state",
  storeManifest: "store.json",
  promptIndex: "prompts.json",
  auditDirectory: "audit",
} as const;

/** A state root or home directory that is not an absolute path. */
export class RelativeGuardPathError extends Error {
  readonly relativePath: string;

  constructor({
    label,
    relativePath,
  }: {
    readonly label: string;
    readonly relativePath: string;
  }) {
    super(`The ${label} must be an absolute path, got '${relativePath}'`);
    this.name = "RelativeGuardPathError";
    this.relativePath = relativePath;
  }
}

function assertAbsolute({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}): void {
  if (!path.isAbsolute(value))
    throw new RelativeGuardPathError({ label, relativePath: value });
}

/** `<home>/Library/Application Support/PiGuard`, the installed state root. */
export function defaultStateRoot({ home }: { readonly home: string }): string {
  assertAbsolute({ label: "home directory", value: home });
  return path.join(home, ...stateRootSegments);
}

/** Every path the daemon and its clients share, under one state root. */
export function guardLayoutFor({ stateRoot }: { readonly stateRoot: string }) {
  assertAbsolute({ label: "state root", value: stateRoot });
  const runDirectory = path.join(stateRoot, guardLayoutNames.runDirectory);
  const storeDirectory = path.join(stateRoot, guardLayoutNames.storeDirectory);
  const stateDirectory = path.join(stateRoot, guardLayoutNames.stateDirectory);
  return {
    stateRoot,
    runDirectory,
    requestSocket: path.join(runDirectory, guardLayoutNames.requestSocket),
    adminSocket: path.join(runDirectory, guardLayoutNames.adminSocket),
    daemonConfig: path.join(stateRoot, guardLayoutNames.daemonConfig),
    storeDirectory,
    profilesFile: path.join(storeDirectory, guardLayoutNames.profilesFile),
    profilesBackup: path.join(storeDirectory, guardLayoutNames.profilesBackup),
    promptsDirectory: path.join(
      storeDirectory,
      guardLayoutNames.promptsDirectory,
    ),
    stateDirectory,
    storeManifest: path.join(stateDirectory, guardLayoutNames.storeManifest),
    promptIndex: path.join(stateDirectory, guardLayoutNames.promptIndex),
    auditDirectory: path.join(stateRoot, guardLayoutNames.auditDirectory),
  };
}

/**
 * The paths Guard protects from the harness's tools (D5, D26): the whole
 * state root, which holds the sockets, the store, the authority state and
 * the audit log.
 */
export function guardProtectedPaths({
  stateRoot,
}: {
  readonly stateRoot: string;
}): [string, ...string[]] {
  return [guardLayoutFor({ stateRoot }).stateRoot];
}
