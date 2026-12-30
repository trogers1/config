import { Type, type Static } from "typebox";
import { epochSchema } from "../modules/protocol.lib";
import { type AuditLog } from "./auditLog";
import { type AuditEvent } from "./auditRecords";

// The daemon's two output streams. Stdout carries exactly one line, the
// `ready` event, for whoever launched it (a test, launchd's wrapper). Stderr
// carries JSON log lines, `lifecycle` and `fatal`: a code, and a detail that
// may hold an error's text and paths, but never a frame's contents.

export const readyEventSchema = Type.Object(
  {
    event: Type.Literal("ready"),
    epoch: epochSchema,
    requestSocket: Type.String({ pattern: "^/" }),
    adminSocket: Type.String({ pattern: "^/" }),
  },
  { additionalProperties: false },
);
export type ReadyEvent = Static<typeof readyEventSchema>;

/** The last line on stderr of a daemon that failed to start or run. */
export const fatalEventSchema = Type.Object(
  {
    event: Type.Literal("fatal"),
    /** The failure's error class name, stable enough to switch on. */
    code: Type.String({ minLength: 1 }),
    message: Type.String(),
  },
  { additionalProperties: false },
);
export type FatalEvent = Static<typeof fatalEventSchema>;

/**
 * A line on stderr about the running daemon: a connection that ended, or
 * something that failed without stopping it (a session's prompt file, an
 * audit record).
 */
export const lifecycleEventSchema = Type.Object(
  {
    event: Type.Literal("lifecycle"),
    /** What happened, stable enough to search for. */
    code: Type.String({ minLength: 1 }),
    /** Why, for whoever reads the log; may name paths. Never sent to a peer. */
    detail: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type LifecycleEvent = Static<typeof lifecycleEventSchema>;

/**
 * The lifecycle code logged when a record could not be written to the audit
 * log and the state change it records applies anyway (an end, a deny).
 */
const auditFailedCode = "audit_failed";

/** An error's text for a log line's detail, with its cause's. */
export function errorDetail({ error }: { readonly error: unknown }): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error
    ? `${String(error)}: ${String(cause)}`
    : String(error);
}

/** Write one `lifecycleEventSchema` line on stderr. */
export function logLifecycle({
  code,
  detail,
}: {
  readonly code: string;
  readonly detail?: string;
}): void {
  const event: LifecycleEvent = {
    event: "lifecycle",
    code,
    ...(detail === undefined ? {} : { detail }),
  };
  process.stderr.write(`${JSON.stringify(event)}\n`);
}

/**
 * Record `event` for a state change that applies whether or not it is
 * recorded (an end, a deny): a record that cannot be written is logged as
 * `audit_failed`, not thrown. A change that must not apply unrecorded calls
 * `audit.append` directly.
 */
export function appendOrLog({
  audit,
  event,
}: {
  readonly audit: Pick<AuditLog, "append">;
  readonly event: AuditEvent;
}): void {
  try {
    audit.append({ event });
  } catch (error) {
    logLifecycle({ code: auditFailedCode, detail: String(error) });
  }
}

export function writeReadyEvent({
  event,
}: {
  readonly event: ReadyEvent;
}): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

export function writeFatalEvent({ error }: { readonly error: unknown }): void {
  const event: FatalEvent =
    error instanceof Error
      ? { event: "fatal", code: error.name, message: error.message }
      : { event: "fatal", code: "UnknownError", message: String(error) };
  process.stderr.write(`${JSON.stringify(event)}\n`);
}
