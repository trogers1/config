import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import {
  baseEnvironment,
  execSpecSchema,
  localBindingEnvironment,
} from "../../modules/core.lib";
import {
  eventNames,
  methodNames,
  protocolSockets,
  protocolVersion,
  type ErrorFrame,
  type EventData,
  type EventMessage,
  type EventName,
  type Hello,
  type MethodErrorCode,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type ProtocolRole,
  type ProtocolSocket,
  type RequestMessage,
  type ResponseMessage,
  type Welcome,
  type WireMessage,
} from "../../modules/protocol.lib";
import { parseOrThrow } from "../../modules/policyHelpers";

// One schema-valid sample of every daemon protocol message (D25), typed by
// the protocol's own tables, so a method or event without a sample fails to
// compile.

export const protocolRoles: readonly ProtocolRole[] =
  Object.values(protocolSockets).flat();
export const protocolSocketNames = Object.keys(protocolSockets).filter(
  (socket): socket is ProtocolSocket => Object.hasOwn(protocolSockets, socket),
);

export const epoch = randomBytes(16).toString("hex");
export const execTicket = randomBytes(32).toString("hex");
const callId = "call-1";
const askId = "ask-1";
const policyRevision = "policy-revision-1";
const sessionState = {
  profile: "builtin:default",
  posture: null,
  revisions: { policy: policyRevision, posture: "posture-revision-1" },
} satisfies EventData<"session.changed">;
export const sessionView = {
  sessionId: "session-1",
  root: "/Users/example/project",
  parentSessionId: null,
  harness: "pi",
  harnessVersion: "1.3.0",
  ...sessionState,
  promptUnavailable: false,
} satisfies EventData<"session.added">["session"];
const shellOperation = { kind: "shell", command: "npm test" } as const;
const askView = {
  askId,
  sessionId: sessionView.sessionId,
  viewRevision: 0,
  subject: {
    kind: "call",
    callId,
    operation: shellOperation,
    owner: "guard",
    message: `Run ${shellOperation.command}?`,
  },
} satisfies EventData<"ask.added">["ask"];
const scratchDirectory = "/private/tmp/pi-guard-example";
const deniedNetwork = { mode: "deny", allowLocalBinding: false } as const;
export const execSpec = {
  version: 1,
  argv: ["/bin/zsh", "-c", shellOperation.command],
  cwd: sessionView.root,
  sessionRoot: sessionView.root,
  home: "/Users/example",
  logTag: `CMD64_${Buffer.from("pi-guard-run-1").toString("base64")}_END_`,
  env: baseEnvironment({ scratchDirectory }),
  filesystem: {
    readAllowRoots: [sessionView.root],
    readDenyRoots: ["/Users/example/.ssh"],
    writeAllowRoots: [sessionView.root, scratchDirectory],
    writeDenyRoots: [`${sessionView.root}/.git/hooks`],
  },
  network: deniedNetwork,
  allowAppleEvents: false,
  allowMachLookup: ["com.apple.trustd.agent"],
} satisfies MethodResult<"exec.redeem">;

const localBindingNetwork = {
  ...deniedNetwork,
  allowLocalBinding: true,
} as const;
const allowedNetwork = { mode: "allow", allowLocalBinding: false } as const;
const allowedLocalBindingNetwork = {
  ...allowedNetwork,
  allowLocalBinding: true,
} as const;
const sampleLocalBindingEnvironment = localBindingEnvironment({
  scratchDirectory,
  inheritedJavaToolOptions: undefined,
});

/**
 * The log tag's limits, read from `execSpecSchema` so the samples at its
 * boundaries move with it: a constant changed on one side only (the Rust
 * parser's length or character set) fails the parity test.
 */
const logTagLimitsSchema = Type.Object({
  maxLength: Type.Integer(),
  pattern: Type.String(),
});
const [logTagLimits, ...otherLogTagLimits] = execSpecSchema.anyOf.map(
  (variant) =>
    parseOrThrow({
      unverifiedData: variant.properties.logTag,
      schema: logTagLimitsSchema,
      message: "an execSpecSchema variant's logTag has no length or pattern",
    }),
);
if (
  logTagLimits === undefined ||
  otherLogTagLimits.some(
    (limits) =>
      limits.maxLength !== logTagLimits.maxLength ||
      limits.pattern !== logTagLimits.pattern,
  )
)
  throw new Error("execSpecSchema's variants disagree on the log tag");
const logTagMaxLength = logTagLimits.maxLength;
const logTagPattern = new RegExp(logTagLimits.pattern, "u");
const printableAscii = Array.from({ length: 0x7f - 0x20 }, (_unused, index) =>
  String.fromCharCode(0x20 + index),
);
const logTagCharacters = printableAscii
  .filter((character) => logTagPattern.test(character))
  .join("");
const refusedLogTagCharacters = printableAscii.filter(
  (character) => !logTagPattern.test(character),
);
/** A tag of `length` characters, cycling through every allowed one. */
function logTagOfLength({ length }: { readonly length: number }): string {
  return logTagCharacters
    .repeat(Math.ceil(length / logTagCharacters.length))
    .slice(0, length);
}

/** The code guard-sbpl's Rust parser reports for each kind of refusal. */
const rustSpecErrorCode = {
  invalidLogTag: "spec_invalid_log_tag",
  unnormalizedPath: "spec_unnormalized_path",
  relativePath: "spec_relative_path",
  malformed: "spec_malformed",
  emptyArgv: "spec_empty_argv",
  nulByte: "spec_nul_byte",
  duplicate: "spec_duplicate",
  machServiceWildcard: "spec_mach_service_wildcard",
  emptyMachService: "spec_empty_mach_service",
  unsupportedVersion: "spec_unsupported_version",
  javaToolOptionsWithoutFlag: "spec_java_tool_options_without_flag",
  javaToolOptionsMismatch: "spec_java_tool_options_mismatch",
} as const;

/** Exec specs that keep the contract: each must be accepted. */
export const validExecSpecs = [
  {
    label: "a log tag of every allowed character",
    spec: { ...execSpec, logTag: logTagCharacters },
  },
  {
    label: "a log tag at the maximum length",
    spec: { ...execSpec, logTag: logTagOfLength({ length: logTagMaxLength }) },
  },
  { label: "network denied", spec: execSpec },
  {
    label: "a cwd below the session root",
    spec: { ...execSpec, cwd: `${sessionView.root}/src` },
  },
  {
    label: "network denied with local binding",
    spec: {
      ...execSpec,
      env: sampleLocalBindingEnvironment,
      network: localBindingNetwork,
    },
  },
  {
    label: "local binding with an inherited JAVA_TOOL_OPTIONS",
    spec: {
      ...execSpec,
      env: localBindingEnvironment({
        scratchDirectory,
        inheritedJavaToolOptions: "-Xmx1g -Dfile.encoding=UTF-8",
      }),
      network: localBindingNetwork,
    },
  },
  {
    label: "an inherited JAVA_TOOL_OPTIONS that already holds the flag",
    spec: {
      ...execSpec,
      env: localBindingEnvironment({
        scratchDirectory,
        inheritedJavaToolOptions: "-Djava.net.preferIPv4Stack=true -Xmx1g",
      }),
      network: localBindingNetwork,
    },
  },
  {
    label: "network allowed, Apple Events and two Mach services",
    spec: {
      ...execSpec,
      env: baseEnvironment({ scratchDirectory }),
      network: allowedNetwork,
      allowAppleEvents: true,
      allowMachLookup: ["com.example.first", "com.example.second"],
    },
  },
  {
    label: "network allowed with local binding",
    spec: {
      ...execSpec,
      env: baseEnvironment({ scratchDirectory }),
      network: allowedLocalBindingNetwork,
    },
  },
  {
    label: "the filesystem root as a read deny root",
    spec: {
      ...execSpec,
      filesystem: { ...execSpec.filesystem, readDenyRoots: ["/"] },
    },
  },
] satisfies { label: string; spec: MethodResult<"exec.redeem"> }[];

/**
 * Exec specs that break the contract: each must be refused, and guard-sbpl's
 * Rust parser must refuse it with `rustCode`.
 */
export const invalidExecSpecs = [
  {
    label: "a log tag one character over the maximum length",
    rustCode: rustSpecErrorCode.invalidLogTag,
    spec: {
      ...execSpec,
      logTag: logTagOfLength({ length: logTagMaxLength + 1 }),
    },
  },
  ...refusedLogTagCharacters.map((character) => ({
    label: `a log tag with ${JSON.stringify(character)} after every allowed character`,
    rustCode: rustSpecErrorCode.invalidLogTag,
    spec: { ...execSpec, logTag: `${logTagCharacters}${character}` },
  })),
  {
    label: "an unnormalized cwd",
    rustCode: rustSpecErrorCode.unnormalizedPath,
    spec: { ...execSpec, cwd: `${execSpec.cwd}/../other` },
  },
  {
    label: "a relative session root",
    rustCode: rustSpecErrorCode.relativePath,
    spec: { ...execSpec, sessionRoot: "project" },
  },
  {
    label: "a relative home",
    rustCode: rustSpecErrorCode.relativePath,
    spec: { ...execSpec, home: "Users/example" },
  },
  {
    label: "an unnormalized home",
    rustCode: rustSpecErrorCode.unnormalizedPath,
    spec: { ...execSpec, home: "/Users/example/" },
  },
  {
    label: "no home",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, home: undefined },
  },
  {
    label: "no session root",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, sessionRoot: undefined },
  },
  {
    label: "an empty log tag",
    rustCode: rustSpecErrorCode.invalidLogTag,
    spec: { ...execSpec, logTag: "" },
  },
  {
    label: "a log tag that could end the profile's string",
    rustCode: rustSpecErrorCode.invalidLogTag,
    spec: { ...execSpec, logTag: 'run") (allow default' },
  },
  {
    label: "a shell that is a relative path",
    rustCode: rustSpecErrorCode.relativePath,
    spec: { ...execSpec, argv: ["zsh", "-c", shellOperation.command] },
  },
  {
    label: "no argv",
    rustCode: rustSpecErrorCode.emptyArgv,
    spec: { ...execSpec, argv: [] },
  },
  {
    label: "an unnormalized shell path",
    rustCode: rustSpecErrorCode.unnormalizedPath,
    spec: { ...execSpec, argv: ["/bin/../bin/zsh", "-c", "true"] },
  },
  {
    label: "a NUL byte in an argument",
    rustCode: rustSpecErrorCode.nulByte,
    spec: { ...execSpec, argv: ["/bin/zsh", "-c", "true\u0000"] },
  },
  {
    label: "a root listed twice",
    rustCode: rustSpecErrorCode.duplicate,
    spec: {
      ...execSpec,
      filesystem: {
        ...execSpec.filesystem,
        readDenyRoots: ["/Users/example/.ssh", "/Users/example/.ssh"],
      },
    },
  },
  {
    label: "a Mach service listed twice",
    rustCode: rustSpecErrorCode.duplicate,
    spec: { ...execSpec, allowMachLookup: ["com.example", "com.example"] },
  },
  {
    label: "a Mach service prefix",
    rustCode: rustSpecErrorCode.machServiceWildcard,
    spec: { ...execSpec, allowMachLookup: ["com.example.prefix.*"] },
  },
  {
    label: "an empty Mach service",
    rustCode: rustSpecErrorCode.emptyMachService,
    spec: { ...execSpec, allowMachLookup: [""] },
  },
  {
    label: "a NUL byte in a Mach service",
    rustCode: rustSpecErrorCode.nulByte,
    spec: { ...execSpec, allowMachLookup: ["com.example\u0000"] },
  },
  {
    label: "a version other than 1",
    rustCode: rustSpecErrorCode.unsupportedVersion,
    spec: { ...execSpec, version: 2 },
  },
  {
    label: "a null JAVA_TOOL_OPTIONS",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, env: { ...execSpec.env, JAVA_TOOL_OPTIONS: null } },
  },
  {
    label: "a root with a trailing slash",
    rustCode: rustSpecErrorCode.unnormalizedPath,
    spec: {
      ...execSpec,
      filesystem: {
        ...execSpec.filesystem,
        writeAllowRoots: [`${sessionView.root}/`],
      },
    },
  },
  {
    label: "an environment variable outside the overlay",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, env: { ...execSpec.env, PATH: "/usr/bin" } },
  },
  {
    label: "no environment overlay",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, env: undefined },
  },
  {
    label: "a relative TMPDIR",
    rustCode: rustSpecErrorCode.relativePath,
    spec: { ...execSpec, env: { ...execSpec.env, TMPDIR: "tmp" } },
  },
  {
    label: "a SANDBOX_RUNTIME other than 1",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, env: { ...execSpec.env, SANDBOX_RUNTIME: "0" } },
  },
  {
    label: "a JAVA_TOOL_OPTIONS without the IPv4 flag",
    rustCode: rustSpecErrorCode.javaToolOptionsWithoutFlag,
    spec: {
      ...execSpec,
      env: {
        ...sampleLocalBindingEnvironment,
        JAVA_TOOL_OPTIONS: "-javaagent:/tmp/agent.jar",
      },
      network: localBindingNetwork,
    },
  },
  {
    label: "a NUL byte in JAVA_TOOL_OPTIONS",
    rustCode: rustSpecErrorCode.nulByte,
    spec: {
      ...execSpec,
      env: {
        ...sampleLocalBindingEnvironment,
        JAVA_TOOL_OPTIONS: "-Xmx1g\u0000 -Djava.net.preferIPv4Stack=true",
      },
      network: localBindingNetwork,
    },
  },
  {
    label: "local binding without JAVA_TOOL_OPTIONS",
    rustCode: rustSpecErrorCode.javaToolOptionsMismatch,
    spec: { ...execSpec, network: localBindingNetwork },
  },
  {
    label: "JAVA_TOOL_OPTIONS with network denied and no local binding",
    rustCode: rustSpecErrorCode.javaToolOptionsMismatch,
    spec: { ...execSpec, env: sampleLocalBindingEnvironment },
  },
  {
    label: "JAVA_TOOL_OPTIONS with network allowed and local binding",
    rustCode: rustSpecErrorCode.javaToolOptionsMismatch,
    spec: {
      ...execSpec,
      env: sampleLocalBindingEnvironment,
      network: allowedLocalBindingNetwork,
    },
  },
  {
    label: "an unpaired surrogate in an argument",
    rustCode: rustSpecErrorCode.malformed,
    spec: { ...execSpec, argv: ["/bin/zsh", "-c", "echo \uD800"] },
  },
  {
    label: "an unpaired surrogate in a root",
    rustCode: rustSpecErrorCode.malformed,
    spec: {
      ...execSpec,
      filesystem: {
        ...execSpec.filesystem,
        readDenyRoots: [`${sessionView.root}/\uDC00`],
      },
    },
  },
  {
    label: "a network domain list",
    rustCode: rustSpecErrorCode.malformed,
    spec: {
      ...execSpec,
      network: { ...execSpec.network, allowedDomains: ["example.com"] },
    },
  },
];

const reviewId = "review-1";
const backupRevision = "policy-revision-0";
const promptFile = "~/prompts/team.md";
const promptText = "The team's guidance";
const storeState = {
  status: "usable",
  revision: policyRevision,
} satisfies EventData<"store.changed">["store"];
const storeCommit = {
  reviewId,
  expectedState: storeState,
  attestation: { kind: "localUiTouchId" },
} satisfies MethodParams<"store.import">;
const profileChange = {
  profile: "team",
  change: "added",
  inheritedOnly: false,
} satisfies Partial<MethodResult<"store.reviewProfile">>;

type MethodSample<Method extends MethodName> = {
  readonly params: MethodParams<Method>;
  readonly result: MethodResult<Method>;
  /** A code the method's own failure may carry. */
  readonly errorCode: MethodErrorCode<Method>;
};
type MethodSamples = { readonly [Method in MethodName]: MethodSample<Method> };

/** One valid params, result and error code per method. */
export const methodSamples: MethodSamples = {
  "session.register": {
    params: {
      harness: sessionView.harness,
      harnessVersion: sessionView.harnessVersion,
      startupCwd: sessionView.root,
      agentDir: "/Users/example/.pi/agent",
      posture: "off",
    },
    result: {
      sessionId: sessionView.sessionId,
      root: sessionView.root,
      parentSessionId: sessionView.parentSessionId,
      ...sessionState,
    },
    errorCode: "session_already_registered",
  },
  "call.request": {
    params: { callId, operation: shellOperation, owner: "guard" },
    result: { state: "pending", askId },
    errorCode: "call_already_exists",
  },
  "call.cancel": {
    params: { callId },
    result: { outcome: "cancelled" },
    errorCode: "unknown_call",
  },
  "call.begin": {
    params: { callId, operation: shellOperation },
    result: { execTicket },
    errorCode: "operation_mismatch",
  },
  "call.finish": {
    params: { callId, exitCode: 1 },
    result: {
      sandboxDenials: {
        status: "reported",
        denials: ["file-write-create /etc/example (touch)"],
        more: 0,
      },
    },
    errorCode: "call_already_finished",
  },
  "session.status": {
    params: {},
    result: { statusLine: `Guard: ${sessionState.profile}` },
    errorCode: "unknown_session",
  },
  "session.explain": {
    params: {
      operation: { kind: "path", context: "read", path: "README.md" },
    },
    result: { explanation: "read README.md: allow" },
    errorCode: "unknown_session",
  },
  "session.prompt": {
    params: {},
    result: { promptSection: "## Guard" },
    errorCode: "unknown_session",
  },
  "session.openUi": {
    params: { view: "profileSelection" },
    result: {},
    errorCode: "too_many_pending",
  },
  "posture.set": {
    params: { posture: "off" },
    result: { state: "applied", ...sessionState },
    errorCode: "posture_exceeds_parent",
  },
  "exec.redeem": {
    params: { ticket: execTicket },
    result: execSpec,
    errorCode: "ticket_used",
  },
  "ask.decide": {
    params: {
      askId,
      choice: {
        kind: "save",
        ruleEdits: [
          {
            kind: "bash",
            rule: { pattern: shellOperation.command, decision: "allow" },
          },
          {
            kind: "customTool",
            toolName: "webfetch",
            rule: { decision: "ask" },
          },
        ],
      },
      viewRevision: askView.viewRevision,
      attestation: { kind: "localUiTouchId" },
    },
    result: {},
    errorCode: "stale_view",
  },
  "profile.openDraft": {
    params: { mode: "create", profile: sessionState.profile },
    result: {
      draft: {
        mode: "create",
        name: profileChange.profile,
        definition: { description: "", extends: [sessionState.profile] },
      },
      revision: policyRevision,
    },
    errorCode: "profile_not_editable",
  },
  "profile.commit": {
    params: storeCommit,
    result: { revision: "policy-revision-2" },
    errorCode: "stale_review",
  },
  "store.review": {
    params: {
      change: {
        kind: "import",
        source: "{}",
        prompts: [{ declaredPath: promptFile, content: promptText }],
      },
    },
    result: {
      reviewId,
      state: storeState,
      candidateRevision: "policy-revision-2",
      backupRevision,
      replaces: { kind: "readable", revision: policyRevision },
      baseline: "current",
      defaultProfile: {
        before: sessionState.profile,
        after: profileChange.profile,
      },
      directoryGlobs: {
        before: [],
        after: [
          { profile: profileChange.profile, directoryGlobs: ["~/work/**"] },
        ],
      },
      profiles: [
        {
          ...profileChange,
          addedRules: 1,
          removedRules: 0,
          reorderedSections: 0,
          unsandboxedRules: { added: 1, removed: 0 },
          sandboxed: { before: null, after: true },
          changedFields: ["description"],
        },
      ],
      prompts: [{ declaredPath: promptFile, change: "added", missing: false }],
      promptFiles: [
        { profile: profileChange.profile, declaredPath: promptFile },
      ],
      sessions: [
        {
          sessionId: sessionView.sessionId,
          before: sessionState.profile,
          after: null,
        },
      ],
      pendingAsks: 1,
    },
    errorCode: "source_refused",
  },
  "store.reviewProfile": {
    params: { reviewId, profile: profileChange.profile },
    result: {
      ...profileChange,
      rules: [
        {
          section: "tools.bash",
          added: [
            {
              rule: {
                pattern: shellOperation.command,
                decision: "allow",
                sandbox: "off",
              },
              index: 3,
            },
          ],
          removed: [],
          reordered: false,
        },
      ],
      fields: [{ field: "description", before: null, after: "The team's" }],
    },
    errorCode: "unknown_review",
  },
  "store.reviewPrompt": {
    params: { reviewId, declaredPath: promptFile },
    result: { declaredPath: promptFile, before: null, after: promptText },
    errorCode: "unknown_review",
  },
  "store.import": {
    params: storeCommit,
    result: { revision: "policy-revision-2" },
    errorCode: "stale_review",
  },
  "store.restore": {
    params: { ...storeCommit, expectedBackupRevision: backupRevision },
    result: { revision: backupRevision },
    errorCode: "backup_unavailable",
  },
  "sandbox.check": {
    params: {},
    result: { sandbox: { status: "usable" } },
    errorCode: "internal_error",
  },
};

type EventSamples = { readonly [Event in EventName]: EventData<Event> };

/** One valid data value per event. */
const eventSamples: EventSamples = {
  "call.resolved": {
    callId,
    askId,
    decision: "allow",
    message: "Allowed once",
  },
  "session.changed": sessionState,
  "approver.snapshot": {
    asks: [askView],
    sessions: [sessionView],
    store: storeState,
    sandbox: { status: "checking" },
  },
  "store.changed": { store: { status: "failed", code: "source_changed" } },
  "sandbox.changed": { sandbox: { status: "failed", code: "check_failed" } },
  "ask.added": { ask: askView },
  "ask.resolved": { askId, decision: "deny" },
  "session.added": { session: sessionView },
  "session.updated": {
    session: {
      ...sessionView,
      posture: "deny",
      revisions: { ...sessionState.revisions, posture: "posture-revision-2" },
    },
  },
  "session.ended": { sessionId: sessionView.sessionId },
};

export const hello = {
  type: "hello",
  protocol: protocolVersion,
  role: "adapter",
  client: { name: "pi-guard", version: "0.1.0" },
} satisfies Hello;
export const welcome = {
  type: "welcome",
  protocol: protocolVersion,
  epoch,
  daemon: { version: "0.1.0", mode: "cooperative" },
} satisfies Welcome;
export const errorFrame = {
  type: "error",
  requestId: 7,
  error: { code: "duplicate_request_id", message: "requestId 7 is in use" },
} satisfies ErrorFrame;

export function requestMessage<Method extends MethodName>({
  method,
  requestId,
}: {
  readonly method: Method;
  readonly requestId: number;
}): RequestMessage<Method> {
  return {
    type: "request",
    requestId,
    method,
    params: methodSamples[method].params,
  };
}

export function successMessage<Method extends MethodName>({
  method,
  requestId,
}: {
  readonly method: Method;
  readonly requestId: number;
}): ResponseMessage<Method> {
  return {
    type: "response",
    requestId,
    ok: true,
    result: methodSamples[method].result,
  };
}

export function failureMessage<Method extends MethodName>({
  method,
  requestId,
  code,
}: {
  readonly method: Method;
  readonly requestId: number;
  readonly code: MethodErrorCode<Method>;
}): ResponseMessage<Method> {
  return {
    type: "response",
    requestId,
    ok: false,
    error: { code, message: `${method} failed` },
  };
}

export function eventMessage<Event extends EventName>({
  event,
}: {
  readonly event: Event;
}): EventMessage<Event> {
  return { type: "event", event, data: eventSamples[event] };
}

/** A custom tool's input exactly `bytes` JSON bytes long. */
export function inputOfBytes({ bytes }: { readonly bytes: number }) {
  return {
    value: "x".repeat(bytes - Buffer.byteLength(JSON.stringify({ value: "" }))),
  };
}

/** One sample of every message family, in a fixed order. */
export const sampleMessages: readonly WireMessage[] = [
  hello,
  welcome,
  ...methodNames.flatMap((method, requestId) => [
    requestMessage({ method, requestId }),
    successMessage({ method, requestId }),
    failureMessage({
      method,
      requestId,
      code: methodSamples[method].errorCode,
    }),
  ]),
  ...eventNames.map((event) => eventMessage({ event })),
  errorFrame,
];
