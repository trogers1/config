import { Type, type Static, type TProperties } from "typebox";
import { operationSchema } from "../modules/core.lib";
import { processIdentitySchema } from "../modules/peerIdentity";
import {
  askChoiceSchema,
  attestationSchema,
  daemonModeSchema,
  epochSchema,
  exitCodeSchema,
  finalDecisionSchema,
  protocolMethods,
  sandboxFailureCodeSchema,
  sessionPostureSchema,
  storeFailureCodeSchema,
} from "../modules/protocol.lib";

// D21, D31: the audit log's records. Every record is one JSON line with the
// same envelope, then the fields of its `kind`. The union is closed and typed;
// a new kind is a new entry in it.

/** The record format version. A reader refuses any other. */
export const auditRecordVersion = 1;

const envelopeProperties = {
  v: Type.Literal(auditRecordVersion),
  /** Starts at 1 and increases by 1 per record across restarts. */
  seq: Type.Integer({ minimum: 1 }),
  /** ISO 8601, UTC. */
  time: Type.String({ minLength: 1 }),
  /** The daemon start that wrote the record. */
  epoch: epochSchema,
};

function recordKind<Kind extends string, Fields extends TProperties>({
  kind,
  fields,
}: {
  readonly kind: Kind;
  readonly fields: Fields;
}) {
  return Type.Object(
    { ...envelopeProperties, kind: Type.Literal(kind), ...fields },
    { additionalProperties: false },
  );
}

const revisionField = { revision: Type.String({ minLength: 1 }) };

/**
 * What a reviewed change records besides its revision. On an import or a
 * restore each is absent only on a record written before the fields existed:
 * version 1 reads those still. Every writer sets them.
 */
const storeReplacementFields = {
  ...revisionField,
  /** How the approver proved presence. */
  attestation: Type.Optional(Type.Index(attestationSchema, ["kind"])),
  /** The source it replaced; `null` when there was none it could read. */
  replacedRevision: Type.Optional(
    Type.Union([revisionField.revision, Type.Null()]),
  ),
  /**
   * The prompt files it installed: the path a profile declares, and the
   * sha256 of the text. Never the text.
   */
  prompts: Type.Optional(
    Type.Array(
      Type.Object(
        { declaredPath: Type.String({ minLength: 1 }), ...revisionField },
        { additionalProperties: false },
      ),
    ),
  ),
};

/** The session and call a call record is about. */
const callFields = {
  sessionId: Type.String({ minLength: 1 }),
  callId: Type.String({ minLength: 1 }),
};

/** What every `ask.resolved` record holds, however the ASK ended. */
const askResolvedFields = {
  askId: Type.String({ minLength: 1 }),
  sessionId: Type.String({ minLength: 1 }),
  /** The call it decided; `null` for a posture or openUi ASK. */
  callId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  attestation: Type.Union([
    Type.Index(attestationSchema, ["kind"]),
    Type.Null(),
  ]),
};
const saveResolutionSchema = Type.Literal(
  "save" satisfies Static<typeof askChoiceSchema>["kind"],
);

/** The binary a self-check ran, which is the only one its result is about. */
const sandboxCheckFields = { guardExecPath: Type.String({ minLength: 1 }) };

/** The peer that tried to redeem a ticket, from the kernel (D24). */
const redeemingPeerField = { peer: processIdentitySchema };

export const auditRecordSchema = Type.Union([
  recordKind({
    kind: "daemon.started",
    fields: { mode: daemonModeSchema },
  }),
  recordKind({ kind: "daemon.stopped", fields: {} }),
  /** The sandbox self-check passed: shell calls may begin (B6). */
  recordKind({ kind: "sandbox.check_passed", fields: sandboxCheckFields }),
  /** The sandbox self-check did not pass: no shell call may begin. */
  recordKind({
    kind: "sandbox.check_failed",
    fields: {
      ...sandboxCheckFields,
      code: sandboxFailureCodeSchema,
      /** The ids of the checks the report says failed. */
      failedChecks: Type.Array(Type.String({ minLength: 1 })),
      /**
       * Free text from guard-exec or the system, which may name paths, with
       * unsafe characters escaped: agents and approvers never get it.
       */
      detail: Type.String(),
    },
  }),
  recordKind({
    kind: "session.registered",
    fields: {
      sessionId: Type.String({ minLength: 1 }),
      root: Type.String({ minLength: 1 }),
      parentSessionId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
      harness: Type.String({ minLength: 1 }),
      harnessVersion: Type.String({ minLength: 1 }),
      profile: Type.String({ minLength: 1 }),
      posture: sessionPostureSchema,
    },
  }),
  recordKind({
    kind: "session.ended",
    fields: { sessionId: Type.String({ minLength: 1 }) },
  }),
  /**
   * A profile was created or edited, or an ASK saved rules. A save has the
   * revision only: its `ask.resolved` record has the attestation.
   */
  recordKind({
    kind: "store.committed",
    fields: {
      ...storeReplacementFields,
      /** The profile created or edited, by its new name. */
      profile: Type.Optional(Type.String({ minLength: 1 })),
    },
  }),
  recordKind({ kind: "store.imported", fields: storeReplacementFields }),
  recordKind({ kind: "store.restored", fields: storeReplacementFields }),
  /**
   * The change recorded just before, which was to install `revision`, failed
   * before its source was on disk and was undone. `complete` is false when a
   * step of the undoing failed too: what is on disk is then what the store's
   * next records say.
   */
  recordKind({
    kind: "store.change_undone",
    fields: { ...revisionField, complete: Type.Boolean() },
  }),
  recordKind({
    kind: "store.failed",
    fields: {
      code: storeFailureCodeSchema,
      /** The diagnostic, which may name paths: approvers get the code only. */
      message: Type.String(),
    },
  }),
  recordKind({ kind: "store.recovered", fields: revisionField }),
  /** Retention dropped the oldest segments; written at a new segment's head. */
  recordKind({
    kind: "audit.truncated",
    fields: { droppedThroughSeq: Type.Integer({ minimum: 0 }) },
  }),
  /**
   * The previous run ended mid-record. The torn record's seq is skipped, so
   * the log shows a gap here and this record explains it.
   */
  recordKind({
    kind: "audit.recovered",
    fields: {
      /** The first seq of the segment that ends in a torn line. */
      tornSegmentFirstSeq: Type.Integer({ minimum: 1 }),
      discardedBytes: Type.Integer({ minimum: 1 }),
    },
  }),
  /** The log was closed healthy: the last record of a clean run. */
  recordKind({ kind: "audit.closed", fields: {} }),
  /**
   * The previous run did not end with `audit.closed`: a crash, or a write that
   * failed and was never recorded. One seq is skipped, so the log shows a gap
   * here; it marks where the loss happened, not how much was lost.
   */
  recordKind({
    kind: "audit.unclean_end",
    fields: {
      /** The epoch of the newest valid record; null if the segment had none. */
      previousEpoch: Type.Union([epochSchema, Type.Null()]),
    },
  }),
  /** A call's final decision, by policy or by an approver's answer. */
  recordKind({
    kind: "call.decided",
    fields: {
      ...callFields,
      operationKind: Type.Index(operationSchema, ["kind"]),
      /**
       * Free text: a shell call's full command, redacted and bounded at
       * append like every string; `null` for any other operation.
       */
      command: Type.Union([Type.String(), Type.Null()]),
      /**
       * Free text: what a non-shell operation acted on, its path or URL,
       * redacted and bounded like `command`; `null` for an operation with
       * neither, a shell call included. Never contents, edit text or a
       * custom tool's input. Absent only on a record written before the
       * field existed: version 1 reads those still. Every writer sets it.
       */
      target: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      decision: finalDecisionSchema,
    },
  }),
  /** A pending call denied by `call.cancel` or by its session ending (D19). */
  recordKind({
    kind: "call.cancelled",
    fields: {
      ...callFields,
      cause: Type.Union([
        Type.Literal("request"),
        Type.Literal("sessionEnded"),
      ]),
    },
  }),
  /** An allowed call started; a shell call was issued a ticket (never logged). */
  recordKind({
    kind: "call.begun",
    fields: { ...callFields, ticketIssued: Type.Boolean() },
  }),
  /**
   * A begun shell call's run ended, as its adapter reports it. A session that
   * ends before the answer has no such record.
   */
  recordKind({
    kind: "call.finished",
    fields: {
      ...callFields,
      exitCode: exitCodeSchema,
      /**
       * How many distinct denials the kernel sandbox logged for the run, or
       * `null` when that is not known. Never what they name.
       */
      denials: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    },
  }),
  /** A ticket traded for its call's exec spec (D32). */
  recordKind({
    kind: "exec.redeemed",
    fields: { ...callFields, ...redeemingPeerField },
  }),
  /**
   * A redeem refused with `code`. The session and call are `null` when the
   * ticket names none (unknown, expired or from another epoch).
   */
  recordKind({
    kind: "exec.refused",
    fields: {
      code: Type.Enum(protocolMethods["exec.redeem"].errorCodes),
      sessionId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
      callId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
      ...redeemingPeerField,
    },
  }),
  /**
   * An ASK left the queue: an approver's choice under its attestation, or
   * `withdrawn` (cancelled, its session ended, or its save could not be
   * resolved) with no attestation.
   */
  recordKind({
    kind: "ask.resolved",
    fields: {
      ...askResolvedFields,
      resolution: Type.Union([
        Type.Exclude(
          Type.Index(askChoiceSchema, ["kind"]),
          saveResolutionSchema,
        ),
        Type.Literal("withdrawn"),
      ]),
    },
  }),
  /** An ASK answered by saving rules, with the policy revision they made. */
  recordKind({
    kind: "ask.resolved",
    fields: {
      ...askResolvedFields,
      resolution: saveResolutionSchema,
      savedRevision: revisionField.revision,
    },
  }),
  /**
   * A session's posture changed, with its new posture revision: at its own
   * request, or tightened by an ancestor's change (D14).
   */
  recordKind({
    kind: "posture.changed",
    fields: {
      sessionId: Type.String({ minLength: 1 }),
      previous: sessionPostureSchema,
      posture: sessionPostureSchema,
      postureRevision: Type.String({ minLength: 1 }),
      /**
       * The ancestor session whose own change tightened it; `null` when it
       * changed at its own request. Absent only on a record written before
       * the field existed: version 1 reads those still. Every writer sets it.
       */
      cascadedFrom: Type.Optional(
        Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
      ),
    },
  }),
]);
export type AuditRecord = Static<typeof auditRecordSchema>;

type EnvelopeKey = keyof typeof envelopeProperties;

type WithoutEnvelope<Record> = Record extends unknown
  ? Omit<Record, EnvelopeKey>
  : never;

/** What a caller appends: a record without the fields the log assigns. */
export type AuditEvent = WithoutEnvelope<AuditRecord>;
