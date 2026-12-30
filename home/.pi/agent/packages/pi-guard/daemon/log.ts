import { Type, type Static } from "typebox";
import { epochSchema } from "../modules/protocol.lib";
import { type AuditLog } from "./auditLog";
import { type AuditEvent } from "./auditRecords";

// The daemon's two output streams. Stdout carries exactly one line, the
// `ready` event, for whoever launched it (a test, launchd's wrapper). Stderr
// carries JSON log lines: lifecycle codes only, never frame contents.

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
 * The lifecycle code logged when a record could not be written to the audit
 * log and the state change it records applies anyway (an end, a deny).
 */
const auditFailedCode = "audit_failed";

/** One connection-lifecycle line on stderr; `code` names what happened. */
export function logLifecycle({
  code,
  detail,
}: {
  readonly code: string;
  readonly detail?: string;
}): void {
  process.stderr.write(
    `${JSON.stringify({ event: "lifecycle", code, ...(detail === undefined ? {} : { detail }) })}\n`,
  );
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
