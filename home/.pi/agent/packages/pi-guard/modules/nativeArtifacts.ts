import path from "node:path";

// Where `npm run build:rust` (scripts/build-native.ts) installs the native
// artifacts the TypeScript side loads or spawns. One owner for the paths, so
// the builder, the loaders and the tests cannot disagree.

/** The Rust workspace. */
export const nativeRoot = path.resolve(import.meta.dirname, "../native");

/** Release artifacts, installed by `npm run build:rust`. */
const nativeDistDirectory = path.join(nativeRoot, "dist");

/** The guard-peer Node binding (`modules/peerIdentity.ts`). */
export const peerIdentityAddonPath = path.join(
  nativeDistDirectory,
  "guard_peer.node",
);

/**
 * The release `guard-exec`, built without the `test-spec-file` feature: it
 * runs only specs redeemed from the daemon.
 */
export const guardExecBinaryPath = path.join(nativeDistDirectory, "guard-exec");
