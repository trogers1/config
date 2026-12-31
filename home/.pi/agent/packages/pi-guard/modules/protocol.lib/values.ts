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
  denialReportLimit,
  childLaunchOperationSchema,
  componentLoadOperationSchema,
  customToolOperationSchema,
  directoryGlobsSchema,
  networkFetchOperationSchema,
  normalizedAbsolutePathSchema,
  operationKinds,
  operationSchema,
  pathOperationSchema,
  postureSchema,
  profileAuthoringDraftSchema,
  searchOperationSchema,
  shellOperationSchema,
  toolOwnerSchema,
} from "../core.lib/index";
import {
  customToolRuleSchema,
  durableDecisionSchema,
  maxCustomProfileNameLength,
  parseOrThrow,
  profileRuleEditSchema,
  protectedPathRuleSchema,
  readPathRuleSchema,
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

/**
 * The most rule edits one ASK save may carry. Each edit is matched against
 * the profile's other rules on the daemon's one thread, so a save is bounded
 * well below what fits a frame.
 */
export const maxRuleEditsPerSave = 64;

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
export const revisionSchema = Type.String({ minLength: 1 });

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
    /**
     * The last prompt section the session was given says its profile's prompt
     * file is unavailable: the store's copy is missing, changed or unreadable.
     * Its rules still apply. Importing the source again, with its prompt
     * files, repairs it.
     */
    promptUnavailable: Type.Boolean(),
  },
  { additionalProperties: false },
);

/** Why the profile store is failed; stable enough for clients to switch on. */
export const storeFailureCodes = [
  /**
   * The manifest cannot be read, is malformed, or has too old a version, or
   * its directory or the state root is not private.
   */
  "manifest_invalid",
  /** The manifest was written by a newer Guard (D22). */
  "manifest_future_version",
  /**
   * The source is a symlink, not a regular file, over the size cap, not
   * owned by the daemon's uid with mode 0600, or not the daemon's to read;
   * or its directory is not private.
   */
  "source_unreadable",
  /** A source exists but the daemon never committed or imported one. */
  "source_unmanaged",
  /** The daemon committed a source, and it is gone. */
  "source_missing",
  /** The source is not the one the daemon last wrote. */
  "source_changed",
] as const;
export const storeFailureCodeSchema = Type.Enum(storeFailureCodes);
export type StoreFailureCode = Static<typeof storeFailureCodeSchema>;

/**
 * The profile store as approvers see it. A failure is its code only: the
 * diagnostic names paths, and is in the audit log.
 */
export const storeStatusSchema = Type.Union([
  Type.Object(
    { status: Type.Literal("usable"), revision: revisionSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("failed"), code: storeFailureCodeSchema },
    { additionalProperties: false },
  ),
]);
export type StoreStatus = Static<typeof storeStatusSchema>;

/** Why Bash is refused until the sandbox self-check passes (B6). */
export const sandboxFailureCodes = [
  /** guard-exec could not be started. */
  "check_not_started",
  /** The check did not finish in time, and was killed. */
  "check_timed_out",
  /** guard-exec failed without a report that says which check did. */
  "check_exited",
  /** The report is over its size limit. */
  "report_too_large",
  /** The report is not JSON, or not of the report's schema. */
  "report_invalid",
  /** guard-exec exited 0, but its report does not say every check passed. */
  "report_contradictory",
  /** The report lacks a check it must have. */
  "report_incomplete",
  /** guard-exec reported that a check failed. */
  "check_failed",
  /** The check passed, but the audit log could not record it. */
  "result_unrecorded",
] as const;
export const sandboxFailureCodeSchema = Type.Enum(sandboxFailureCodes);
export type SandboxFailureCode = Static<typeof sandboxFailureCodeSchema>;

/**
 * The sandbox as approvers see it. `checking` is only before the first
 * result: a later check leaves the status as it was until it finishes. A
 * failure is its code only: the diagnostic is in the audit log.
 */
export const sandboxStatusSchema = Type.Union([
  Type.Object(
    { status: Type.Literal("checking") },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("usable") },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("failed"), code: sandboxFailureCodeSchema },
    { additionalProperties: false },
  ),
]);
export type SandboxStatus = Static<typeof sandboxStatusSchema>;

/** A finished run's exit status, or `null` when a signal ended it. */
export const exitCodeSchema = Type.Union([
  Type.Integer({ minimum: 0, maximum: 255 }),
  Type.Null(),
]);

/**
 * What the kernel sandbox denied a finished run. Advisory: it explains a
 * failure and decides nothing.
 */
export const sandboxDenialsSchema = Type.Union([
  /** The run succeeded, or failed with no denial recorded. */
  Type.Object(
    { status: Type.Literal("none") },
    { additionalProperties: false },
  ),
  /**
   * Denials of this run, each once, in the order they came. The list may be
   * incomplete: a denial of a path too long for the system log names no run.
   */
  Type.Object(
    {
      status: Type.Literal("reported"),
      /** Escaped for a terminal; the denied process chose the names in it. */
      denials: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        maxItems: denialReportLimit,
      }),
      /** At least how many more distinct denials there were. */
      more: Type.Integer({ minimum: 0 }),
    },
    { additionalProperties: false },
  ),
  /** None was seen, but one may have been missed. */
  Type.Object(
    { status: Type.Literal("unavailable") },
    { additionalProperties: false },
  ),
]);
export type SandboxDenials = Static<typeof sandboxDenialsSchema>;

/**
 * The source an import or a restore replaces. An `unreadable` one (a
 * symlink, a FIFO, over the size cap, not private) is never read, so nothing
 * can be said of its content: it is set aside, not made the backup.
 */
const replacedSourceSchema = Type.Union([
  Type.Object({ kind: Type.Literal("none") }, { additionalProperties: false }),
  Type.Object(
    { kind: Type.Literal("readable"), revision: revisionSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("unreadable") },
    { additionalProperties: false },
  ),
]);
export type ReplacedSource = Static<typeof replacedSourceSchema>;

/** Prompt files as an approver's client sends them: it reads them, as the user. */
const promptContentsSchema = Type.Array(
  Type.Object(
    { declaredPath: Type.String(), content: Type.String() },
    { additionalProperties: false },
  ),
);

/** A change to the profile store, as an approver asks to review it. */
export const storeChangeSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("import"),
      source: Type.String(),
      /**
       * The text of each prompt file the source's profiles declare, one per
       * distinct path, spelled as declared. The approver's client reads the
       * files; the daemon keeps the text and never opens the paths.
       */
      prompts: promptContentsSchema,
    },
    { additionalProperties: false },
  ),
  /** Creates, edits or renames one profile in the store's source. */
  Type.Object(
    {
      kind: Type.Literal("draft"),
      draft: profileAuthoringDraftSchema,
      /**
       * New text for the prompt file the draft's own profile declares; empty
       * to keep the stored text of that path. No other path may be named.
       */
      prompts: promptContentsSchema,
    },
    { additionalProperties: false },
  ),
  /** Installs the store's own backup, so no source crosses the wire. */
  Type.Object(
    { kind: Type.Literal("restore") },
    { additionalProperties: false },
  ),
]);

const countSchema = Type.Integer({ minimum: 0 });

/** What a review says of each profile whose resolved policy changes. */
const profileChangeProperties = {
  profile: identifierSchema,
  change: Type.Union([
    Type.Literal("added"),
    Type.Literal("removed"),
    Type.Literal("changed"),
  ]),
  /**
   * The profile's own declaration is the same: the change comes only through
   * `extends`, from another profile or a custom rule set.
   */
  inheritedOnly: Type.Boolean(),
};

/** One changed profile in a review's summary; `store.reviewProfile` has it all. */
const profileChangeSummarySchema = Type.Object(
  {
    ...profileChangeProperties,
    /** Rules in every section, those inherited included. */
    addedRules: countSchema,
    removedRules: countSchema,
    /** Sections whose kept rules come in another order, which can decide. */
    reorderedSections: countSchema,
    /** Of those rules, the ones that run Bash outside the sandbox. */
    unsandboxedRules: Type.Object(
      { added: countSchema, removed: countSchema },
      { additionalProperties: false },
    ),
    /**
     * Whether the profile runs Bash in a sandbox at all, on each side; `null`
     * where it does not exist.
     */
    sandboxed: Type.Object(
      {
        before: Type.Union([Type.Boolean(), Type.Null()]),
        after: Type.Union([Type.Boolean(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    /** The settings, other than rules, whose resolved value changes. */
    changedFields: Type.Array(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

const directoryGlobDeclarationsSchema = Type.Array(
  Type.Object(
    { profile: identifierSchema, directoryGlobs: directoryGlobsSchema },
    { additionalProperties: false },
  ),
);

/** What an approver is shown of a change to the whole source. */
export const storeReviewSchema = Type.Object(
  {
    reviewId: identifierSchema,
    /** The store as it was reviewed, which the commit must name and find. */
    state: storeStatusSchema,
    /** The revision the store will be at once the change is committed. */
    candidateRevision: revisionSchema,
    /**
     * The backup now; `null` when there is none that can be read. A restore
     * installs it, and an import over a readable source replaces it.
     */
    backupRevision: Type.Union([revisionSchema, Type.Null()]),
    replaces: replacedSourceSchema,
    /**
     * What the changes below are against. `none` means there is no source to
     * trust (the store is failed, or its source no longer loads), so every
     * profile is shown as added whatever was there.
     */
    baseline: Type.Union([Type.Literal("current"), Type.Literal("none")]),
    defaultProfile: Type.Object(
      {
        /** `null` without a baseline. */
        before: Type.Union([identifierSchema, Type.Null()]),
        after: identifierSchema,
      },
      { additionalProperties: false },
    ),
    /**
     * Every directory-glob declaration on each side, in source order, which
     * breaks ties between matches; `null` when they are the same.
     */
    directoryGlobs: Type.Union([
      Type.Object(
        {
          before: directoryGlobDeclarationsSchema,
          after: directoryGlobDeclarationsSchema,
        },
        { additionalProperties: false },
      ),
      Type.Null(),
    ]),
    /** Every profile whose resolved policy changes, and no other. */
    profiles: Type.Array(profileChangeSummarySchema),
    /**
     * Every prompt file either side has, by declared path; its text is in
     * `store.reviewPrompt`. Compared by the text a session would be given,
     * so one with no usable text on a side counts as absent there.
     */
    prompts: Type.Array(
      Type.Object(
        {
          declaredPath: Type.String(),
          change: Type.Union([
            Type.Literal("added"),
            Type.Literal("removed"),
            Type.Literal("changed"),
            Type.Literal("unchanged"),
          ]),
          /**
           * A profile will declare it, but the store holds no usable text for
           * it. Only for a restore, or for a profile a draft does not edit;
           * it prevents neither.
           */
          missing: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
    /** The prompt file each profile declares itself. Only the path. */
    promptFiles: Type.Array(
      Type.Object(
        { profile: identifierSchema, declaredPath: Type.String() },
        { additionalProperties: false },
      ),
    ),
    /**
     * Every live session's profile under the current store and under the
     * change; `null` where its calls are blocked.
     */
    sessions: Type.Array(
      Type.Object(
        {
          sessionId: identifierSchema,
          before: Type.Union([identifierSchema, Type.Null()]),
          after: Type.Union([identifierSchema, Type.Null()]),
        },
        { additionalProperties: false },
      ),
    ),
    /**
     * ASKs pending now. A commit leaves them pending but stale: an
     * `allowOnce` then ends in a deny and a save is refused.
     */
    pendingAsks: countSchema,
  },
  { additionalProperties: false },
);

const changedRulesSchema = Type.Array(
  Type.Object(
    {
      rule: Type.Union([
        readPathRuleSchema,
        writePathRuleSchema,
        protectedPathRuleSchema,
        ruleSchema,
        customToolRuleSchema,
      ]),
      /**
       * Its place in the resolved section: the new one's for an added rule,
       * the old one's for a removed one. Between rules of equal specificity
       * the later one wins.
       */
      index: countSchema,
    },
    { additionalProperties: false },
  ),
);

/** One changed profile in full: its resolved policy, inherited rules too. */
export const profileChangeSchema = Type.Object(
  {
    ...profileChangeProperties,
    rules: Type.Array(
      Type.Object(
        {
          /** `readPaths`, `writePaths`, `protectedPathRules`, `tools.<name>`. */
          section: Type.String({ minLength: 1 }),
          added: changedRulesSchema,
          removed: changedRulesSchema,
          /**
           * The rules on both sides come in another order. Between rules of
           * equal specificity the later one wins.
           */
          reordered: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
    /** Each side is the setting's resolved value, or `null` when unset. */
    fields: Type.Array(
      Type.Object(
        {
          field: Type.String({ minLength: 1 }),
          before: Type.Unknown(),
          after: Type.Unknown(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** A decision the daemon reports as final: never `ask`. */
export const finalDecisionSchema = durableDecisionSchema;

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
      ruleEdits: Type.Array(profileRuleEditSchema, {
        minItems: 1,
        maxItems: maxRuleEditsPerSave,
      }),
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
export type Attestation = Static<typeof attestationSchema>;

/** An empty params or result object. */
export const emptyObjectSchema = Type.Object(
  {},
  { additionalProperties: false },
);
