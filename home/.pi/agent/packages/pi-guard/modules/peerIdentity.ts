import fs from "node:fs";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { peerIdentityAddonPath } from "./nativeArtifacts";
import { parseOrThrow } from "./policyHelpers";

// Kernel peer identity and process ancestry (D24) from the guard-peer Rust
// crate, through its napi binding. Every value the addon returns is
// validated here before it is trusted. Processes are identified by pid plus
// start time, never by pid alone, and a socket's peer is read only through
// `peerIdentity`, whose audit-token bracket names the process it read; there
// is no pid-only peer lookup.

const buildNativeCommand = "npm run build:rust";

/**
 * The binding's error codes: `PeerError::code()` in
 * native/crates/guard-peer/src/error.rs, plus the binding's own conversion
 * codes. The addon's `errorCodes()` must list exactly these when it loads.
 */
export const peerIdentityErrorCodes = {
  invalidPid: "invalid_pid",
  peerEidFailed: "peer_eid_failed",
  socketOptionFailed: "socket_option_failed",
  socketOptionSize: "socket_option_size",
  processNotFound: "process_not_found",
  processTableFailed: "process_table_failed",
  processTableSize: "process_table_size",
  corruptProcessTable: "corrupt_process_table",
  executablePathFailed: "executable_path_failed",
  processReplaced: "process_replaced",
  ancestorVanished: "ancestor_vanished",
  ancestorReplaced: "ancestor_replaced",
  unexpectedRoot: "unexpected_root",
  peerReplaced: "peer_replaced",
  inconsistentPeer: "inconsistent_peer",
  invalidFd: "invalid_fd",
  conversionFailed: "conversion_failed",
} as const;
const peerIdentityErrorCodeSchema = Type.Enum(peerIdentityErrorCodes);
export type PeerIdentityErrorCode = Static<typeof peerIdentityErrorCodeSchema>;

/** `sizeof(audit_token_t)`: `unsigned int val[8]` (mach/message.h). */
export const auditTokenBytes = 32;
const hexDigitsPerByte = 2;

const int32Minimum = -(2 ** 31);
const int32Maximum = 2 ** 31 - 1;
const uint32Maximum = 2 ** 32 - 1;
/** What the binding's `pid: i32` accepts; the crate decides validity. */
const pidArgumentSchema = Type.Integer({
  minimum: int32Minimum,
  maximum: int32Maximum,
});
const pidSchema = Type.Integer({ minimum: 1, maximum: int32Maximum });
const idSchema = Type.Integer({ minimum: 0, maximum: uint32Maximum });
/** `proc_pidpath`'s answer: always an absolute path. */
const absolutePathSchema = Type.String({ pattern: "^/" });
const startTimeSchema = Type.Object(
  {
    seconds: Type.Integer({ minimum: 0, maximum: uint32Maximum }),
    microseconds: Type.Integer({ minimum: 0, maximum: 999_999 }),
  },
  { additionalProperties: false },
);
/** One process, named so a reused pid cannot stand for it. */
export const processIdentitySchema = Type.Object(
  { pid: pidSchema, startTime: startTimeSchema },
  { additionalProperties: false },
);
/** An audit token's fields, decoded by libbsm in the binding. */
const auditTokenFieldsSchema = Type.Object(
  {
    pid: pidSchema,
    euid: idSchema,
    egid: idSchema,
    /** Changes on every exec. */
    pidversion: Type.Integer({ minimum: int32Minimum, maximum: int32Maximum }),
  },
  { additionalProperties: false },
);
const peerCredentialsSchema = Type.Object(
  {
    /** Effective uid when the peer connected (`getpeereid`). */
    uid: idSchema,
    /** Effective gid when the peer connected (`getpeereid`). */
    gid: idSchema,
    /** The socket's last user (`LOCAL_PEERPID`), the token's pid. */
    pid: pidSchema,
    /** The `audit_token_t` bytes as lowercase hex. */
    auditToken: Type.String({
      pattern: `^[0-9a-f]{${auditTokenBytes * hexDigitsPerByte}}$`,
    }),
    auditTokenFields: auditTokenFieldsSchema,
  },
  { additionalProperties: false },
);
const peerIdentitySchema = Type.Object(
  {
    credentials: peerCredentialsSchema,
    /** The peer process, read between two identical audit tokens. */
    identity: processIdentitySchema,
    executablePath: absolutePathSchema,
  },
  { additionalProperties: false },
);
const processInfoSchema = Type.Object(
  {
    pid: pidSchema,
    /** 0 only for launchd, whose parent is the kernel. */
    ppid: Type.Integer({ minimum: 0, maximum: int32Maximum }),
    /** Effective uid. */
    uid: idSchema,
    startTime: startTimeSchema,
    executablePath: absolutePathSchema,
  },
  { additionalProperties: false },
);
/** Nearest first: the process itself, then each parent up to launchd. */
const ancestrySchema = Type.Array(processIdentitySchema, { minItems: 1 });

export type ProcessIdentity = Static<typeof processIdentitySchema>;
export type PeerIdentity = Static<typeof peerIdentitySchema>;
export type ProcessInfo = Static<typeof processInfoSchema>;

const nativeFunctionSchema = Type.Function([Type.Unknown()], Type.Unknown());
const addonSchema = Type.Object({
  errorCodes: Type.Function([], Type.Unknown()),
  peerIdentity: nativeFunctionSchema,
  processInfo: nativeFunctionSchema,
  ancestry: nativeFunctionSchema,
});
type PeerIdentityAddon = Static<typeof addonSchema>;
const addonErrorCodesSchema = Type.Array(Type.String());
const knownErrorCodes: readonly string[] = Object.values(
  peerIdentityErrorCodes,
);

const socketHandleSchema = Type.Object({ fd: Type.Integer() });

class PeerIdentityAddonMissingError extends Error {
  readonly addonPath: string;

  constructor({ addonPath }: { readonly addonPath: string }) {
    super(
      `pi-guard's peer identity addon is missing at ${addonPath}; run \`${buildNativeCommand}\` in the pi-guard package`,
    );
    this.name = "PeerIdentityAddonMissingError";
    this.addonPath = addonPath;
  }
}

/** The socket has no open file descriptor (not connected, or destroyed). */
export class SocketFdUnavailableError extends Error {
  constructor() {
    super("The socket has no open file descriptor to read its peer from");
    this.name = "SocketFdUnavailableError";
  }
}

/** The addon's error codes are not the ones this module knows. */
export class PeerIdentityAddonCodesMismatchError extends Error {
  readonly missing: readonly string[];
  readonly unexpected: readonly string[];

  constructor({
    addonPath,
    missing,
    unexpected,
  }: {
    readonly addonPath: string;
    readonly missing: readonly string[];
    readonly unexpected: readonly string[];
  }) {
    super(
      `The peer identity addon at ${addonPath} does not report this module's error codes (missing: ${missing.join(", ") || "none"}; unexpected: ${unexpected.join(", ") || "none"}); rebuild it with \`${buildNativeCommand}\``,
    );
    this.name = "PeerIdentityAddonCodesMismatchError";
    this.missing = missing;
    this.unexpected = unexpected;
  }
}

/** A failure reported by the guard-peer crate or its binding. */
export class PeerIdentityError extends Error {
  readonly code: PeerIdentityErrorCode;

  constructor({
    code,
    description,
    cause,
  }: {
    readonly code: PeerIdentityErrorCode;
    readonly description: string;
    readonly cause: Error;
  }) {
    super(description, { cause });
    this.name = "PeerIdentityError";
    this.code = code;
  }
}

let loadedAddon: PeerIdentityAddon | undefined;

function addon(): PeerIdentityAddon {
  if (loadedAddon) return loadedAddon;
  if (!fs.existsSync(peerIdentityAddonPath))
    throw new PeerIdentityAddonMissingError({
      addonPath: peerIdentityAddonPath,
    });
  const unverifiedAddon: unknown = createRequire(import.meta.url)(
    peerIdentityAddonPath,
  );
  loadedAddon = verifiedAddon({
    unverifiedAddon,
    addonPath: peerIdentityAddonPath,
  });
  return loadedAddon;
}

/**
 * The loaded addon, once it has the expected functions and reports exactly
 * the error codes in `peerIdentityErrorCodes`.
 */
export function verifiedAddon({
  unverifiedAddon,
  addonPath,
}: {
  readonly unverifiedAddon: unknown;
  readonly addonPath: string;
}): PeerIdentityAddon {
  const loaded = parseOrThrow({
    unverifiedData: unverifiedAddon,
    schema: addonSchema,
    message: `Invalid peer identity addon at ${addonPath}`,
  });
  const addonCodes = parseOrThrow({
    unverifiedData: loaded.errorCodes(),
    schema: addonErrorCodesSchema,
    message: `Invalid error codes from the peer identity addon at ${addonPath}`,
  });
  const missing = knownErrorCodes.filter((code) => !addonCodes.includes(code));
  const unexpected = addonCodes.filter(
    (code, index) =>
      !knownErrorCodes.includes(code) || addonCodes.indexOf(code) !== index,
  );
  if (missing.length > 0 || unexpected.length > 0)
    throw new PeerIdentityAddonCodesMismatchError({
      addonPath,
      missing,
      unexpected,
    });
  return loaded;
}

/**
 * A native failure, recognized by the `code` the binding sets, as a
 * PeerIdentityError. Any other error is rethrown unchanged. That branch is
 * defensive: only napi's own argument-conversion errors reach it, as the
 * load check guarantees guard-peer reports no code this module lacks.
 */
function nativeError({ error }: { readonly error: unknown }): unknown {
  if (!(error instanceof Error)) return error;
  const code: unknown = Reflect.get(error, "code");
  if (!Value.Check(peerIdentityErrorCodeSchema, code)) return error;
  return new PeerIdentityError({
    code,
    description: error.message,
    cause: error,
  });
}

function callAddon<Schema extends TSchema>({
  call,
  schema,
  message,
}: {
  readonly call: (addon: PeerIdentityAddon) => unknown;
  readonly schema: Schema;
  readonly message: string;
}): Static<Schema> {
  const loaded = addon();
  let unverifiedData: unknown;
  try {
    unverifiedData = call(loaded);
  } catch (error) {
    throw nativeError({ error });
  }
  return parseOrThrow({ unverifiedData, schema, message });
}

function socketFd({ socket }: { readonly socket: Socket }): number {
  // Node exposes a connected socket's descriptor only on its internal handle.
  const handle: unknown = Reflect.get(socket, "_handle");
  if (!Value.Check(socketHandleSchema, handle) || handle.fd < 0)
    throw new SocketFdUnavailableError();
  return handle.fd;
}

/**
 * The kernel's view of the peer of a connected Unix socket: its credentials,
 * and the process and executable they were consistently read from. Call it
 * synchronously on accept; never look the peer up again by pid. The socket
 * must stay open for the call (it is synchronous).
 */
export function peerIdentity({
  socket,
}: {
  readonly socket: Socket;
}): PeerIdentity {
  const fd = socketFd({ socket });
  return callAddon({
    call: (loaded) => loaded.peerIdentity({ fd }),
    schema: peerIdentitySchema,
    message: "Invalid peer identity from the peer identity addon",
  });
}

/**
 * Parent, effective uid, start time and executable path of a live process.
 *
 * This looks the process up by bare pid. It does not detect an exec between
 * two reads (the pid and start time survive one), and it must not be used to
 * name a socket's peer: use `peerIdentity`, which reads the audit token.
 */
export function processInfo({ pid }: { readonly pid: number }): ProcessInfo {
  const checkedPid = parseOrThrow({
    unverifiedData: pid,
    schema: pidArgumentSchema,
    message: "Invalid pid",
  });
  return callAddon({
    call: (loaded) => loaded.processInfo({ pid: checkedPid }),
    schema: processInfoSchema,
    message: "Invalid process info from the peer identity addon",
  });
}

/**
 * The chain from `expected` up to launchd, nearest first. The walk starts
 * from a known identity (from `peerIdentity`, or a process's own), never a
 * bare pid: a pid that no longer names `expected`, or that changes during the
 * walk, throws, as does an ancestor that exits or whose pid is reused. A
 * partial chain is never returned.
 */
export function ancestry({
  expected,
}: {
  readonly expected: ProcessIdentity;
}): readonly ProcessIdentity[] {
  const checkedExpected = parseOrThrow({
    unverifiedData: expected,
    schema: processIdentitySchema,
    message: "Invalid expected process identity",
  });
  return callAddon({
    call: (loaded) => loaded.ancestry({ expected: checkedExpected }),
    schema: ancestrySchema,
    message: "Invalid ancestry from the peer identity addon",
  });
}
