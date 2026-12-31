import fs from "node:fs";
import path from "node:path";
import { Type, type Static } from "typebox";
import { parseOrThrow } from "../modules/policyHelpers";
import { daemonModeSchema } from "../modules/protocol.lib";
import { limitOverridesSchema, resolveLimits, type Limits } from "./limits";

// `daemon.json` (D26): what the daemon needs before it can serve. Socket, run,
// store, state and audit paths are not keys: they derive from `stateRoot`
// through `guardLayoutFor`, so the daemon and the adapters cannot disagree.

const absolutePathSchema = Type.String({ pattern: "^/" });

const daemonConfigSchema = Type.Object(
  {
    version: Type.Literal(1),
    mode: daemonModeSchema,
    /** The D26 state root: owned by the daemon's uid, mode 0700. */
    stateRoot: absolutePathSchema,
    /** The home directory sessions are resolved against (Phase 6: per uid). */
    home: absolutePathSchema,
    /** Executables allowed on the admin socket, besides the uid check. */
    approvers: Type.Array(
      Type.Object(
        { executablePath: absolutePathSchema },
        { additionalProperties: false },
      ),
    ),
    /**
     * The installed guard-exec, which the self-check runs. The check says
     * nothing of another binary, so an adapter must run this one.
     */
    guardExecPath: absolutePathSchema,
    limits: Type.Optional(limitOverridesSchema),
  },
  { additionalProperties: false },
);

/** A loaded `daemon.json`, with every limit resolved. */
export type DaemonConfig = Omit<Static<typeof daemonConfigSchema>, "limits"> & {
  readonly limits: Limits;
};

/** The config path given is not absolute. */
export class RelativeDaemonConfigPathError extends Error {
  constructor({ configPath }: { readonly configPath: string }) {
    super(`The daemon config path must be absolute, got '${configPath}'`);
    this.name = "RelativeDaemonConfigPathError";
  }
}

/** The config file cannot be read. */
export class DaemonConfigUnreadableError extends Error {
  constructor({
    configPath,
    cause,
  }: {
    readonly configPath: string;
    readonly cause: unknown;
  }) {
    super(`Cannot read the daemon config at ${configPath}`, { cause });
    this.name = "DaemonConfigUnreadableError";
  }
}

/** The config file is not valid JSON, or does not match the schema. */
export class InvalidDaemonConfigError extends Error {
  constructor({
    configPath,
    cause,
  }: {
    readonly configPath: string;
    readonly cause: unknown;
  }) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`Invalid daemon config at ${configPath}: ${reason}`, { cause });
    this.name = "InvalidDaemonConfigError";
  }
}

/** Read and validate `daemon.json`; every failure throws a specific error. */
export function loadDaemonConfig({
  configPath,
}: {
  readonly configPath: string;
}): DaemonConfig {
  if (!path.isAbsolute(configPath))
    throw new RelativeDaemonConfigPathError({ configPath });
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (cause) {
    throw new DaemonConfigUnreadableError({ configPath, cause });
  }
  try {
    const { limits, ...rest } = parseOrThrow({
      unverifiedData: JSON.parse(text),
      schema: daemonConfigSchema,
      message: "daemon config",
    });
    return { ...rest, limits: resolveLimits({ overrides: limits }) };
  } catch (cause) {
    throw new InvalidDaemonConfigError({ configPath, cause });
  }
}
