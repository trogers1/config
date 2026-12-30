import { randomBytes } from "node:crypto";
import {
  Type,
  type Static,
  type TObject,
  type TProperties,
  type TSchema,
  type TString,
} from "typebox";
import {
  childLaunchOperationSchema,
  componentLoadOperationSchema,
  customToolOperationSchema,
  networkFetchOperationSchema,
  normalizedAbsolutePathSchema,
  operationKinds,
  operationSchema,
  pathOperationSchema,
  postureSchema,
  searchOperationSchema,
  shellOperationSchema,
  toolOwnerSchema,
} from "../core.lib/index";
import {
  customToolNameSchema,
  customToolRuleSchema,
  decisionSchema,
  maxCustomProfileNameLength,
  protectedPathRuleSchema,
  readPathRuleSchema,
  parseOrThrow,
  ruleSchema,
  writePathRuleSchema,
} from "../policyHelpers";

/**
 * Values shared by the protocol's methods and events: identifiers, session
 * and ASK views, decisions, and approver choices.
 */

/** The connection roles. Each socket admits only its own (D25). */
export const protocolRoleSchema = Type.Union([
  /** A harness adapter (Pi's extension, a Phase 5 shim). */
  Type.Literal("adapter"),
  /** `guard-exec`, redeeming a shell ticket. */
  Type.Literal("exec"),
  /** A trusted approver UI (D29). */
  Type.Literal("approver"),
]);
export type ProtocolRole = Static<typeof protocolRoleSchema>;

/** The roles each socket admits. */
export const protocolSockets = {
  request: ["adapter", "exec"],
  admin: ["approver"],
} as const satisfies Record<string, readonly ProtocolRole[]>;
export type ProtocolSocket = keyof typeof protocolSockets;

/**
 * The longest program name, version, harness label or id (session, call,
 * ASK) a client may send. The daemon audits, logs and keeps them, so they
 * are bounded well below the frame cap. It is the profile store's bound on
 * a custom profile name, so every profile a session is under fits its
 * `profile` field.
 */
export const maxSoftwareFieldLength = maxCustomProfileNameLength;

/** The longest `startupCwd` a session registration may carry. */
export const maxStartupCwdLength = 1024;

/** The longest `agentDir` a session registration may report. */
export const maxAgentDirLength = 1024;

/**
 * The longest text a requested operation may carry: a shell command, path,
 * URL, name, content hash or argv item; the JSON bytes of a custom tool's
 * input and of a launch's argv are bounded by it too. The daemon's answers
 * and events repeat it, rewritten longer and JSON-escaped, so it is bounded
 * well below the frame cap. Pi's in-process operation is not bounded.
 */
export const maxOperationTextLength = 64 * 1024;

/** A core text field's schema, its constraints kept, bounded in length. */
function boundedText({
  text,
  maxLength,
}: {
  readonly text: TString;
  readonly maxLength: number;
}) {
  return Type.String({ ...text, maxLength });
}

/** A core operation schema with some of its text fields bounded. */
function boundedOperation<
  Properties extends TProperties,
  // Only the operation's own fields, so a misspelled key cannot add one.
  Bounded extends Partial<Record<keyof Properties, TSchema>>,
>({
  operation,
  bounded,
}: {
  readonly operation: TObject<Properties>;
  readonly bounded: Bounded;
}) {
  return Type.Object(
    { ...operation.properties, ...bounded },
    { additionalProperties: false },
  );
}

const operationText = ({ text }: { readonly text: TString }) =>
  boundedText({ text, maxLength: maxOperationTextLength });

/**
 * An operation an adapter asks the daemon to decide or explain: any
 * operation, with every text field bounded; `parseMessage` bounds a custom
 * tool's input and a launch's argv by their JSON bytes. A rewritten
 * operation the daemon answers with may be longer, so `call.begin` takes
 * any operation.
 */
export const requestedOperationSchema = Type.Union([
  boundedOperation({
    operation: shellOperationSchema,
    bounded: {
      command: operationText({
        text: shellOperationSchema.properties.command,
      }),
    },
  }),
  boundedOperation({
    operation: pathOperationSchema,
    bounded: {
      path: operationText({ text: pathOperationSchema.properties.path }),
    },
  }),
  boundedOperation({
    operation: searchOperationSchema,
    bounded: {
      path: operationText({ text: searchOperationSchema.properties.path }),
    },
  }),
  boundedOperation({
    operation: networkFetchOperationSchema,
    bounded: {
      url: operationText({ text: networkFetchOperationSchema.properties.url }),
    },
  }),
  boundedOperation({
    operation: customToolOperationSchema,
    bounded: {
      toolName: operationText({
        text: customToolOperationSchema.properties.toolName,
      }),
    },
  }),
  boundedOperation({
    operation: childLaunchOperationSchema,
    bounded: {
      argv: Type.Array(
        operationText({
          text: childLaunchOperationSchema.properties.argv.items,
        }),
      ),
    },
  }),
  boundedOperation({
    operation: componentLoadOperationSchema,
    bounded: {
      name: operationText({
        text: componentLoadOperationSchema.properties.name,
      }),
      contentHash: operationText({
        text: componentLoadOperationSchema.properties.contentHash,
      }),
    },
  }),
]);
/** The kind literals of an operation union's members, sorted. */
function unionKinds({
  union,
}: {
  readonly union: {
    readonly anyOf: readonly {
      readonly properties: { readonly kind: { readonly const: string } };
    }[];
  };
}): string {
  return union.anyOf
    .map((member) => member.properties.kind.const)
    .sort()
    .join(",");
}
if (
  unionKinds({ union: requestedOperationSchema }) !==
  [...operationKinds].sort().join(",")
)
  throw new Error("requestedOperationSchema must bound every operation kind");

/** The largest request id: ids are JSON numbers, exact only to 2^53 - 1. */
export const maxRequestId = Number.MAX_SAFE_INTEGER;

/** A client-chosen id, unique among a connection's outstanding requests. */
export const requestIdSchema = Type.Integer({
  minimum: 0,
  maximum: maxRequestId,
});

/** An id the daemon or adapter assigns: session, call, or ASK. */
export const identifierSchema = Type.String({
  minLength: 1,
  maxLength: maxSoftwareFieldLength,
});

/** An opaque revision; equal strings mean unchanged state. */
const revisionSchema = Type.String({ minLength: 1 });

/** 128 random bits, hex: one per daemon start (D21, D25). */
export const epochSchema = Type.String({ pattern: "^[0-9a-f]{32}$" });
const epochBytes = 16;

/** A fresh epoch for one daemon start. */
export function newEpoch(): Static<typeof epochSchema> {
  return parseOrThrow({
    unverifiedData: randomBytes(epochBytes).toString("hex"),
    schema: epochSchema,
    message: "Invalid epoch",
  });
}

/** 256 random bits, hex: a single-use exec ticket (D32). */
export const execTicketSchema = Type.String({ pattern: "^[0-9a-f]{64}$" });

/** Increases whenever an ASK's view model changes (D28). */
export const viewRevisionSchema = Type.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
});

/** No posture is `null`: remaining ASKs prompt. */
export const sessionPostureSchema = Type.Union([postureSchema, Type.Null()]);

/** What the daemon decided for a session: profile, posture, revisions. */
export const sessionStateSchema = Type.Object(
  {
    profile: identifierSchema,
    posture: sessionPostureSchema,
    revisions: Type.Object(
      {
        /**
         * The profile source the session's engine adopted; `null` while its
         * profile configuration is invalid, when every call is denied.
         */
        policy: Type.Union([revisionSchema, Type.Null()]),
        posture: revisionSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

/** A registered session as the daemon reports it. */
export const sessionIdentityProperties = {
  sessionId: identifierSchema,
  /** The daemon-resolved session root (D18). */
  root: normalizedAbsolutePathSchema,
  /** From process ancestry (D30); `null` for a top-level session. */
  parentSessionId: Type.Union([identifierSchema, Type.Null()]),
};

/** A session as approvers see it. */
export const sessionViewSchema = Type.Object(
  {
    ...sessionIdentityProperties,
    /** A display label, not an identity. */
    harness: Type.String({ minLength: 1 }),
    harnessVersion: Type.String({ minLength: 1 }),
    ...sessionStateSchema.properties,
  },
  { additionalProperties: false },
);

/** A decision the daemon reports as final: never `ask`. */
export const finalDecisionSchema = Type.Exclude(
  decisionSchema,
  Type.Literal("ask"),
);

/** A decided call: its decision, the reason, and any rewrite (D15). */
export const callDecisionProperties = {
  decision: finalDecisionSchema,
  message: Type.String(),
  /** The operation to run instead, such as a search with protected globs. */
  rewrittenOperation: Type.Optional(operationSchema),
};

/** The views an adapter may ask approvers to show. */
export const openUiViewSchema = Type.Union([
  Type.Literal("profileSelection"),
  Type.Literal("authoring"),
  Type.Literal("posture"),
  Type.Literal("audit"),
]);

/** What a pending ASK asks the user to approve. */
const askSubjectSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("call"),
      callId: identifierSchema,
      operation: operationSchema,
      owner: toolOwnerSchema,
      /** The rendered request text. */
      message: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("posture"), posture: postureSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("openUi"), view: openUiViewSchema },
    { additionalProperties: false },
  ),
]);

/** A pending ASK as approvers see it. */
export const askViewSchema = Type.Object(
  {
    askId: identifierSchema,
    sessionId: identifierSchema,
    viewRevision: viewRevisionSchema,
    subject: askSubjectSchema,
  },
  { additionalProperties: false },
);

/**
 * One reviewed rule edit an approver saves: a row in the profile file's own
 * rule schema, for the collection named by `kind`.
 */
const ruleEditSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal("bash"), rule: ruleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("read"), rule: readPathRuleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("write"), rule: writePathRuleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("protected"), rule: protectedPathRuleSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("customTool"),
      toolName: customToolNameSchema,
      rule: customToolRuleSchema,
    },
    { additionalProperties: false },
  ),
]);

/** An approver's answer to an ASK. */
export const askChoiceSchema = Type.Union([
  Type.Object({ kind: Type.Literal("deny") }, { additionalProperties: false }),
  Type.Object(
    { kind: Type.Literal("allowOnce") },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("save"),
      ruleEdits: Type.Array(ruleEditSchema, { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
]);

/**
 * How the approver proved user presence. Phase 4 builds only the local UI's
 * Touch ID; a phone attestation adds a signed kind later (D29).
 */
export const attestationSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal("localUiTouchId") },
    { additionalProperties: false },
  ),
]);

/** An empty params or result object. */
export const emptyObjectSchema = Type.Object(
  {},
  { additionalProperties: false },
);
