import { Type, type Static, type TSchema } from "typebox";
import {
  absolutePathSchema,
  execSpecSchema,
  operationSchema,
  postureOff,
  postureSchema,
  profileAuthoringDraftSchema,
  toolOwnerSchema,
} from "../core.lib/index";
import {
  ProtocolError,
  commonResponseErrorCodes,
  type ProtocolErrorCode,
} from "./errors";
import {
  askChoiceSchema,
  attestationSchema,
  callDecisionProperties,
  emptyObjectSchema,
  execTicketSchema,
  exitCodeSchema,
  identifierSchema,
  maxSoftwareFieldLength,
  maxAgentDirLength,
  maxStartupCwdLength,
  openUiViewSchema,
  profileChangeSchema,
  requestedOperationSchema,
  revisionSchema,
  sandboxDenialsSchema,
  sandboxStatusSchema,
  sessionIdentityProperties,
  sessionStateSchema,
  storeChangeSchema,
  storeReviewSchema,
  storeStatusSchema,
  viewRevisionSchema,
  type ProtocolRole,
} from "./values";

type MethodDefinition = {
  /** The only role that may call the method. */
  readonly role: ProtocolRole;
  readonly params: TSchema;
  readonly result: TSchema;
  /** Codes a failed response may carry, besides the common ones. */
  readonly errorCodes: readonly ProtocolErrorCode[];
};

const pendingAskSchema = Type.Object(
  { state: Type.Literal("pending"), askId: identifierSchema },
  { additionalProperties: false },
);

/** A posture a client asks for; `off` clears it so remaining ASKs prompt. */
const requestedPostureSchema = Type.Union([
  ...postureSchema.anyOf,
  Type.Literal(postureOff),
]);

/** What committing a reviewed change to the store takes. */
const storeCommitProperties = {
  reviewId: identifierSchema,
  /** The `state` the approver was shown. */
  expectedState: storeStatusSchema,
  attestation: attestationSchema,
};
/** The revision the store is now at. */
const storeCommitResultSchema = Type.Object(
  { revision: revisionSchema },
  { additionalProperties: false },
);
const storeCommitErrorCodes = [
  "attestation_invalid",
  "unknown_review",
  "stale_review",
  "source_refused",
  "store_change_unrecorded",
] as const satisfies readonly ProtocolErrorCode[];

/**
 * Every request method: who may call it, its params and result, and the
 * error codes it answers with. The protocol's types and JSON Schemas derive
 * from this table, so adding a method is one entry.
 */
export const protocolMethods = {
  /** Register this connection's one session (D18, D30). */
  "session.register": {
    role: "adapter",
    params: Type.Object(
      {
        /**
         * The posture to start with (D14). A child gets the stricter of this
         * and its parent's; `allow` is refused (`posture_not_permitted`).
         */
        posture: Type.Optional(requestedPostureSchema),
        /** A label for display and mapping, not an identity. */
        harness: Type.String({
          minLength: 1,
          maxLength: maxSoftwareFieldLength,
        }),
        harnessVersion: Type.String({
          minLength: 1,
          maxLength: maxSoftwareFieldLength,
        }),
        startupCwd: Type.String({
          ...absolutePathSchema,
          maxLength: maxStartupCwdLength,
        }),
        /**
         * The client's own agent directory (P-1), when it differs from the
         * one the daemon derives for the harness. Deny-only: it adds a
         * credential deny for its `auth.json` and never grants a read.
         */
        agentDir: Type.Optional(
          Type.String({
            ...absolutePathSchema,
            maxLength: maxAgentDirLength,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    result: Type.Object(
      { ...sessionIdentityProperties, ...sessionStateSchema.properties },
      { additionalProperties: false },
    ),
    errorCodes: [
      "session_already_registered",
      "session_root_invalid",
      "harness_unsupported",
      "store_unavailable",
      "lineage_unavailable",
      "posture_not_permitted",
    ],
  },
  /** Decide a tool call; an ASK resolves later through `call.resolved`. */
  "call.request": {
    role: "adapter",
    params: Type.Object(
      {
        /** Unique per session; a reused id is an error, not a replay. */
        callId: identifierSchema,
        operation: requestedOperationSchema,
        owner: toolOwnerSchema,
      },
      { additionalProperties: false },
    ),
    result: Type.Union([
      Type.Object(
        { state: Type.Literal("decided"), ...callDecisionProperties },
        { additionalProperties: false },
      ),
      pendingAskSchema,
    ]),
    errorCodes: ["unknown_session", "call_already_exists", "too_many_pending"],
  },
  /** Deny a still-pending call (D19); idempotent once it has resolved. */
  "call.cancel": {
    role: "adapter",
    params: Type.Object(
      { callId: identifierSchema },
      { additionalProperties: false },
    ),
    result: Type.Object(
      {
        outcome: Type.Union([
          Type.Literal("cancelled"),
          Type.Literal("alreadyResolved"),
        ]),
      },
      { additionalProperties: false },
    ),
    errorCodes: ["unknown_session", "unknown_call"],
  },
  /**
   * Start an allowed call's execution (P5): the operation and revisions
   * must match the decision. A shell call receives its exec ticket.
   */
  "call.begin": {
    role: "adapter",
    params: Type.Object(
      { callId: identifierSchema, operation: operationSchema },
      { additionalProperties: false },
    ),
    result: Type.Object(
      { execTicket: Type.Optional(execTicketSchema) },
      { additionalProperties: false },
    ),
    errorCodes: [
      "unknown_session",
      "unknown_call",
      "call_not_allowed",
      "call_cancelled",
      "call_already_begun",
      "operation_mismatch",
      "stale_revision",
      "sandbox_unavailable",
    ],
  },
  /**
   * A begun shell call's run has ended: how, and in return what the kernel
   * sandbox denied it. Once per call. The call's ticket no longer runs.
   */
  "call.finish": {
    role: "adapter",
    params: Type.Object(
      { callId: identifierSchema, exitCode: exitCodeSchema },
      { additionalProperties: false },
    ),
    result: Type.Object(
      { sandboxDenials: sandboxDenialsSchema },
      { additionalProperties: false },
    ),
    errorCodes: [
      "unknown_session",
      "unknown_call",
      "call_not_begun",
      "call_not_shell",
      "call_already_finished",
    ],
  },
  /** The session's status line. */
  "session.status": {
    role: "adapter",
    params: emptyObjectSchema,
    result: Type.Object(
      { statusLine: Type.String() },
      { additionalProperties: false },
    ),
    errorCodes: ["unknown_session"],
  },
  /** Explain how the session's policy decides an operation. */
  "session.explain": {
    role: "adapter",
    params: Type.Object(
      { operation: requestedOperationSchema },
      { additionalProperties: false },
    ),
    result: Type.Object(
      { explanation: Type.String() },
      { additionalProperties: false },
    ),
    errorCodes: ["unknown_session"],
  },
  /** The session's rendered prompt section. */
  "session.prompt": {
    role: "adapter",
    params: emptyObjectSchema,
    result: Type.Object(
      { promptSection: Type.String() },
      { additionalProperties: false },
    ),
    errorCodes: ["unknown_session"],
  },
  /**
   * Ask approvers to show a view. Returns once queued; a change the view
   * makes to the session arrives as a `session.changed` event.
   */
  "session.openUi": {
    role: "adapter",
    params: Type.Object(
      { view: openUiViewSchema },
      { additionalProperties: false },
    ),
    result: emptyObjectSchema,
    errorCodes: ["unknown_session", "too_many_pending"],
  },
  /** `deny` and `off` apply at once; `allow` queues an approval (D14). */
  "posture.set": {
    role: "adapter",
    params: Type.Object(
      {
        posture: requestedPostureSchema,
      },
      { additionalProperties: false },
    ),
    result: Type.Union([
      Type.Object(
        { state: Type.Literal("applied"), ...sessionStateSchema.properties },
        { additionalProperties: false },
      ),
      pendingAskSchema,
    ]),
    errorCodes: [
      "unknown_session",
      "too_many_pending",
      "posture_exceeds_parent",
    ],
  },
  /**
   * Redeem a single-use shell ticket for its exec spec (D32). The daemon
   * requires the session's harness among the redeeming peer's ancestors.
   */
  "exec.redeem": {
    role: "exec",
    params: Type.Object(
      { ticket: execTicketSchema },
      { additionalProperties: false },
    ),
    result: execSpecSchema,
    errorCodes: [
      "ticket_invalid",
      "ticket_used",
      "peer_not_authorized",
      "call_cancelled",
      "stale_revision",
      "unknown_session",
    ],
  },
  /**
   * Decide a pending ASK against the view the approver showed. The first
   * valid decision wins (D29). A `save` whose rule edits include a Bash rule
   * with `sandbox: "off"` is accepted only under an attestation that proves
   * user presence; the daemon refuses any other with
   * `unsandboxed_rule_requires_user_presence`. A save is refused as
   * `stale_revision` when the policy or posture changed since the call was
   * requested. Once saved, the call is decided again under the new policy
   * (D16); a rule that does not cover it leaves it denied.
   */
  "ask.decide": {
    role: "approver",
    params: Type.Object(
      {
        askId: identifierSchema,
        choice: askChoiceSchema,
        viewRevision: viewRevisionSchema,
        attestation: attestationSchema,
      },
      { additionalProperties: false },
    ),
    result: emptyObjectSchema,
    errorCodes: [
      "unknown_ask",
      "already_resolved",
      "stale_view",
      "attestation_invalid",
      "unsandboxed_rule_requires_user_presence",
      "stale_revision",
      "save_refused",
    ],
  },
  /**
   * A draft to edit and send whole to `store.review`: a new profile that
   * extends `profile`, or `profile` itself as the user's file declares it.
   * The daemon keeps no draft. `revision` is the store's when it was opened:
   * a review whose `state` has another is against a newer source.
   */
  "profile.openDraft": {
    role: "approver",
    params: Type.Object(
      {
        mode: Type.Index(profileAuthoringDraftSchema, ["mode"]),
        profile: identifierSchema,
      },
      { additionalProperties: false },
    ),
    result: Type.Object(
      { draft: profileAuthoringDraftSchema, revision: revisionSchema },
      { additionalProperties: false },
    ),
    errorCodes: [
      "store_unavailable",
      "unknown_profile",
      "profile_not_editable",
    ],
  },
  /**
   * Review a change to the profile store, before `store.import`,
   * `store.restore` or `profile.commit` commits it. The connection holds one
   * review: a new one, even one that is refused, drops the last, and so does
   * closing. Changes nothing.
   */
  "store.review": {
    role: "approver",
    params: Type.Object(
      { change: storeChangeSchema },
      { additionalProperties: false },
    ),
    result: storeReviewSchema,
    errorCodes: [
      "source_refused",
      "prompt_missing",
      "prompt_refused",
      "backup_unavailable",
      "review_too_large",
      "store_unavailable",
      "draft_refused",
      "unknown_profile",
      "profile_not_editable",
    ],
  },
  /** One profile the held review lists as changed, in full. */
  "store.reviewProfile": {
    role: "approver",
    params: Type.Object(
      { reviewId: identifierSchema, profile: identifierSchema },
      { additionalProperties: false },
    ),
    result: profileChangeSchema,
    errorCodes: ["unknown_review"],
  },
  /** One prompt file the held review lists, in full on both sides. */
  "store.reviewPrompt": {
    role: "approver",
    params: Type.Object(
      { reviewId: identifierSchema, declaredPath: Type.String() },
      { additionalProperties: false },
    ),
    result: Type.Object(
      {
        declaredPath: Type.String(),
        /** The text sessions are given now; `null` for none. */
        before: Type.Union([Type.String(), Type.Null()]),
        /** The text they will be given; `null` for none. */
        after: Type.Union([Type.String(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    errorCodes: ["unknown_review"],
  },
  /**
   * Install exactly what the held import review was given: the source, and
   * the text of the prompt files it declares. A readable
   * source it replaces becomes the backup. A refusal that wrote nothing
   * keeps the review.
   */
  "store.import": {
    role: "approver",
    params: Type.Object(storeCommitProperties, { additionalProperties: false }),
    result: storeCommitResultSchema,
    errorCodes: storeCommitErrorCodes,
  },
  /**
   * Install the backup the held restore review showed. A readable source it
   * replaces becomes the backup, so a second restore undoes the first.
   */
  "store.restore": {
    role: "approver",
    params: Type.Object(
      { ...storeCommitProperties, expectedBackupRevision: revisionSchema },
      { additionalProperties: false },
    ),
    result: storeCommitResultSchema,
    errorCodes: [...storeCommitErrorCodes, "backup_unavailable"],
  },
  /**
   * Install exactly the source and prompt text the held draft review showed,
   * not the draft applied again. The source it replaces becomes the backup.
   */
  "profile.commit": {
    role: "approver",
    params: Type.Object(storeCommitProperties, { additionalProperties: false }),
    result: storeCommitResultSchema,
    errorCodes: storeCommitErrorCodes,
  },
  /**
   * Run the sandbox self-check again, or join the one that is running, and
   * answer with the status it leaves. Bash stays as it was until then. The
   * check goes on if the approver leaves.
   */
  "sandbox.check": {
    role: "approver",
    params: emptyObjectSchema,
    result: Type.Object(
      { sandbox: sandboxStatusSchema },
      { additionalProperties: false },
    ),
    errorCodes: [],
  },
} as const satisfies Record<string, MethodDefinition>;

type ProtocolMethods = typeof protocolMethods;
export type MethodName = keyof ProtocolMethods;
export type MethodParams<Method extends MethodName> = Static<
  ProtocolMethods[Method]["params"]
>;
export type MethodResult<Method extends MethodName> = Static<
  ProtocolMethods[Method]["result"]
>;
export type MethodErrorCode<Method extends MethodName> =
  | ProtocolMethods[Method]["errorCodes"][number]
  | (typeof commonResponseErrorCodes)[number];
/** The methods a role may call. */
export type RoleMethod<Role extends ProtocolRole> = {
  [Method in MethodName]: ProtocolMethods[Method]["role"] extends Role
    ? Method
    : never;
}[MethodName];

function hasMethodName(candidate: {
  readonly name: string;
}): candidate is { readonly name: MethodName } {
  return Object.hasOwn(protocolMethods, candidate.name);
}

/** The protocol method with this name (own keys only), or `unknown_method`. */
export function methodNamed({ name }: { readonly name: string }): MethodName {
  const candidate = { name };
  if (!hasMethodName(candidate))
    throw new ProtocolError({
      code: "unknown_method",
      message: `Unknown protocol method '${name}'`,
    });
  return candidate.name;
}

/** Every method name, in table order. */
export const methodNames: readonly MethodName[] = Object.keys(
  protocolMethods,
).map((name) => methodNamed({ name }));

function isCalledBy<Role extends ProtocolRole>(candidate: {
  readonly method: MethodName;
  readonly role: Role;
}): candidate is { readonly method: RoleMethod<Role>; readonly role: Role } {
  return protocolMethods[candidate.method].role === candidate.role;
}

/** The method, if the role may call it, or `role_not_allowed`. */
export function roleMethod<Role extends ProtocolRole>({
  method,
  role,
}: {
  readonly method: MethodName;
  readonly role: Role;
}): RoleMethod<Role> {
  const candidate = { method, role };
  if (!isCalledBy(candidate))
    throw new ProtocolError({
      code: "role_not_allowed",
      message: `Role '${role}' may not call '${method}'`,
    });
  return candidate.method;
}

/** Every code a method's failed response may carry. */
export function methodErrorCodes<Method extends MethodName>({
  method,
}: {
  readonly method: Method;
}): readonly MethodErrorCode<Method>[] {
  return [...protocolMethods[method].errorCodes, ...commonResponseErrorCodes];
}
