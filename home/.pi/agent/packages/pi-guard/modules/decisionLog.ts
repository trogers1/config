import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import { askRuleCandidateSchema, parseOrThrow } from "./policyHelpers";
import { postureSchema } from "./posture";
import {
  checkPrivateDirectory,
  openPrivateFile,
  readPrivateFile,
  writePrivateFile,
} from "./privateState";
import { decisionLogDirectoryEnvironmentVariable } from "./sessionLineage";

/**
 * Every permission decision the gate makes, kept so `/posture-audit` can
 * suggest profile rules. See plans/posture-audit.md. Records hold raw
 * requests (no redaction); protection is the private directory and the
 * default protected-path rule.
 */

export const decisionLogRetentionDays = 30;
/** How many days `/posture-audit` reviews when no count is given. */
export const postureAuditDefaultDays = 14;
export const decisionLogMaxFileBytes = 1024 * 1024;
/** Room for the truncation marker, which may follow a full file. */
const truncationMarkerMaxBytes = 128;
/** Dismissed group keys hold suggestions, so allow several logs' worth. */
const dismissedMaxBytes = 4 * decisionLogMaxFileBytes;
/** Longer requests are cut, so one huge command cannot fill a file. */
const requestMaxLength = 2048;
/** Larger custom-tool inputs are not kept as suggestions. */
export const customToolSuggestionMaxBytes = 16 * 1024;
export const decisionLogLabel = "decision log";
const label = decisionLogLabel;
const dismissedFileName = "dismissed.json";
const recordFilePattern = /^(\d{4}-\d{2}-\d{2})-(.+)\.jsonl$/u;
const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const dayMs = 24 * 60 * 60 * 1000;

/** Directory name under Pi's agent directory. */
export const decisionLogDirectoryName = "pi-guard-decisions";

/**
 * The default location, under Pi's agent directory. The default
 * protected-path rules deny this same directory.
 */
export function decisionLogDefaultDirectory({
  home,
}: {
  readonly home: string;
}): string {
  return path.join(home, ".pi", "agent", decisionLogDirectoryName);
}

/** The directory in use and the trusted ancestor its checks start from. */
function decisionLogLocation(): {
  readonly directory: string;
  readonly root: string;
} {
  const override = process.env[decisionLogDirectoryEnvironmentVariable];
  if (override === undefined || override === "")
    return {
      directory: decisionLogDefaultDirectory({ home: os.homedir() }),
      root: os.homedir(),
    };
  if (!path.isAbsolute(override))
    throw new Error(
      `${decisionLogDirectoryEnvironmentVariable} must be an absolute path: ${override}`,
    );
  // Test-only. The override is trusted as its own root: its parent may be
  // a shared temporary directory.
  return { directory: override, root: override };
}

const permissionRequestKindSchema = Type.Union([
  Type.Literal("bash"),
  Type.Literal("read"),
  Type.Literal("write"),
  Type.Literal("custom"),
]);
export type PermissionRequestKind = Static<typeof permissionRequestKindSchema>;

/** What the prompt would have offered to save, as replayable data. */
const decisionSuggestionSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("rules"),
      candidates: Type.Array(askRuleCandidateSchema, { minItems: 1 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("custom"),
      toolName: Type.String({ minLength: 1 }),
      input: Type.Unknown(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("none"), reason: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
]);
export type DecisionSuggestion = Static<typeof decisionSuggestionSchema>;

const decisionSourceSchema = Type.Union([
  Type.Literal("posture"),
  Type.Literal("user"),
  Type.Literal("no-ui"),
]);
const decisionOutcomeSchema = Type.Union([
  Type.Literal("deny"),
  Type.Literal("allow"),
  Type.Literal("allow-once"),
  Type.Literal("saved-allow"),
  Type.Literal("saved-deny"),
]);
export type DecisionOutcome = Static<typeof decisionOutcomeSchema>;

/** Outcomes that refused the request, including a saved deny rule. */
const deniedOutcomes: ReadonlySet<DecisionOutcome> = new Set([
  "deny",
  "saved-deny",
] satisfies DecisionOutcome[]);

function isDeniedOutcome({
  outcome,
}: {
  readonly outcome: DecisionOutcome;
}): boolean {
  return deniedOutcomes.has(outcome);
}

const nullableString = Type.Union([Type.String(), Type.Null()]);

const decisionRecordSchema = Type.Object(
  {
    v: Type.Literal(1),
    type: Type.Literal("decision"),
    id: Type.String({ minLength: 1 }),
    time: Type.String({ minLength: 1 }),
    sessionId: Type.String({ pattern: sessionIdPattern.source }),
    sessionFile: nullableString,
    /** The session leaf when the decision was made: the turn. */
    entryId: nullableString,
    toolCallId: Type.String(),
    /** The launching session, when this session is a subagent child. */
    parentSessionId: Type.Union([
      Type.String({ pattern: sessionIdPattern.source }),
      Type.Null(),
    ]),
    cwd: Type.String({ minLength: 1 }),
    /** Relative path rules are anchored here. */
    startupCwd: Type.String({ minLength: 1 }),
    repoRoot: nullableString,
    profile: Type.String({ minLength: 1 }),
    posture: Type.Union([postureSchema, Type.Null()]),
    source: decisionSourceSchema,
    outcome: decisionOutcomeSchema,
    kind: permissionRequestKindSchema,
    toolName: Type.String({ minLength: 1 }),
    request: Type.String({ maxLength: requestMaxLength + 1 }),
    suggestion: decisionSuggestionSchema,
    askRuleGuidance: Type.Array(Type.String()),
  },
  { additionalProperties: false },
);
export type DecisionRecord = Static<typeof decisionRecordSchema>;
/** What a caller supplies; the log adds identity, time, and version. */
export type DecisionRecordInput = Omit<
  DecisionRecord,
  "v" | "type" | "id" | "time"
>;

const truncationRecordSchema = Type.Object(
  {
    v: Type.Literal(1),
    type: Type.Literal("truncated"),
    time: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);
const logLineSchema = Type.Union([
  decisionRecordSchema,
  truncationRecordSchema,
]);

const dismissedSchema = Type.Object(
  { v: Type.Literal(1), groups: Type.Array(Type.String()) },
  { additionalProperties: false },
);

function cappedRequest({ request }: { readonly request: string }): string {
  return request.length > requestMaxLength
    ? `${request.slice(0, requestMaxLength)}…`
    : request;
}

/** Keep a custom-tool suggestion only when its input is small enough. */
export function customToolSuggestion({
  toolName,
  input,
}: {
  readonly toolName: string;
  readonly input: unknown;
}): DecisionSuggestion {
  const size = Buffer.byteLength(JSON.stringify(input) ?? "", "utf8");
  return size > customToolSuggestionMaxBytes
    ? {
        kind: "none",
        reason: `The tool input is larger than ${customToolSuggestionMaxBytes} bytes.`,
      }
    : { kind: "custom", toolName, input };
}

/** The nearest ancestor of `cwd` holding `.git`, or null outside a repository. */
export function findRepoRoot({ cwd }: { readonly cwd: string }): string | null {
  for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    if (path.dirname(current) === current) return null;
  }
}

function recordFile({
  directory,
  time,
  sessionId,
}: {
  readonly directory: string;
  readonly time: string;
  readonly sessionId: string;
}): string {
  if (!sessionIdPattern.test(sessionId))
    throw new Error(`Cannot log decisions for session id '${sessionId}'.`);
  return path.join(directory, `${time.slice(0, 10)}-${sessionId}.jsonl`);
}

/** Whether the file already ends with a truncation marker. */
function endsTruncated({
  descriptor,
}: {
  readonly descriptor: number;
}): boolean {
  const size = fs.fstatSync(descriptor).size;
  const length = Math.min(size, 256);
  const tail = Buffer.alloc(length);
  fs.readSync(descriptor, tail, 0, length, size - length);
  const lastLine = tail.toString("utf8").trimEnd().split("\n").pop() ?? "";
  // A partial line (the tail cut it) is not a marker.
  try {
    parseOrThrow({
      unverifiedData: JSON.parse(lastLine),
      schema: truncationRecordSchema,
      message: "Not a truncation marker",
    });
    return true;
  } catch {
    return false;
  }
}

/** Append one decision. Throws on an unsafe directory or invalid record. */
export function appendDecisionRecord({
  record,
}: {
  readonly record: DecisionRecordInput;
}): DecisionRecord {
  const time = new Date().toISOString();
  const complete = parseOrThrow({
    unverifiedData: {
      v: 1,
      type: "decision",
      id: randomUUID(),
      time,
      ...record,
      request: cappedRequest({ request: record.request }),
    } satisfies DecisionRecord,
    schema: decisionRecordSchema,
    message: "Invalid decision log record",
  });
  const { directory, root } = decisionLogLocation();
  checkPrivateDirectory({ root, directory, label, create: true });
  const file = recordFile({ directory, time, sessionId: record.sessionId });
  const opened = openPrivateFile({
    file,
    label,
    flags: fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT,
  });
  if (opened === undefined)
    throw new Error(`Could not create the ${label} file: ${file}`);
  const { descriptor, stat } = opened;
  try {
    const line = `${JSON.stringify(complete)}\n`;
    const marker = `${JSON.stringify({ v: 1, type: "truncated", time } satisfies Static<typeof truncationRecordSchema>)}\n`;
    const { size } = stat;
    if (
      size + Buffer.byteLength(line, "utf8") + Buffer.byteLength(marker) <=
      decisionLogMaxFileBytes
    )
      fs.writeSync(descriptor, line);
    else if (!endsTruncated({ descriptor })) fs.writeSync(descriptor, marker);
  } finally {
    fs.closeSync(descriptor);
  }
  return complete;
}

/** Delete record files older than the retention period. */
export function pruneDecisionLog({ now }: { readonly now: Date }): void {
  const { directory, root } = decisionLogLocation();
  if (!checkPrivateDirectory({ root, directory, label, create: false })) return;
  const cutoff = now.getTime() - decisionLogRetentionDays * dayMs;
  for (const name of fs.readdirSync(directory)) {
    const day = recordFilePattern.exec(name)?.[1];
    if (day !== undefined && Date.parse(`${day}T00:00:00Z`) < cutoff)
      fs.rmSync(path.join(directory, name));
  }
}

type DecisionLogRead = {
  readonly records: readonly DecisionRecord[];
  /** Unreadable lines and unexpected files, with their locations. */
  readonly problems: readonly string[];
  /** Files that hit the size cap, so their sessions are incomplete. */
  readonly truncatedFiles: readonly string[];
};

/** Read every record from the last `days` days. */
export function readDecisionLog({
  now,
  days,
}: {
  readonly now: Date;
  readonly days: number;
}): DecisionLogRead {
  const { directory, root } = decisionLogLocation();
  if (!checkPrivateDirectory({ root, directory, label, create: false }))
    return { records: [], problems: [], truncatedFiles: [] };
  const firstDay = new Date(now.getTime() - days * dayMs)
    .toISOString()
    .slice(0, 10);
  const records: DecisionRecord[] = [];
  const problems: string[] = [];
  const truncatedFiles: string[] = [];
  for (const name of fs.readdirSync(directory).sort()) {
    if (name === dismissedFileName) continue;
    const day = recordFilePattern.exec(name)?.[1];
    if (day === undefined) {
      problems.push(`${path.join(directory, name)}: unexpected file`);
      continue;
    }
    if (day < firstDay) continue;
    const file = path.join(directory, name);
    const contents = readPrivateFile({
      file,
      label,
      maxBytes: decisionLogMaxFileBytes + truncationMarkerMaxBytes,
    });
    // Pruned or removed since the directory was listed.
    if (contents === undefined) continue;
    const lines = contents.split("\n");
    for (const [index, line] of lines.entries()) {
      if (line === "") continue;
      try {
        const parsed = parseOrThrow({
          unverifiedData: JSON.parse(line),
          schema: logLineSchema,
          message: "Invalid decision log line",
        });
        if (parsed.type === "truncated") truncatedFiles.push(file);
        else records.push(parsed);
      } catch (error) {
        problems.push(
          `${file}:${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return { records, problems, truncatedFiles };
}

/** Code-unit order: unlike localeCompare, the same in every locale. */
function compareCodeUnits({
  left,
  right,
}: {
  readonly left: string;
  readonly right: string;
}): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** JSON with object keys sorted, so equal inputs give equal group keys. */
function stableJson({ value }: { readonly value: unknown }): string {
  if (Array.isArray(value))
    return `[${value.map((item) => stableJson({ value: item })).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .sort(([left], [right]) => compareCodeUnits({ left, right }))
      .map(
        ([key, item]) =>
          `${JSON.stringify(key)}:${stableJson({ value: item })}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

type SuggestedRecord = DecisionRecord & {
  readonly suggestion: Exclude<DecisionSuggestion, { kind: "none" }>;
};

/** Requests that would save the same rule(s) to the same profile. */
function groupKey({ record }: { readonly record: SuggestedRecord }): string {
  const { suggestion } = record;
  const rule =
    suggestion.kind === "custom"
      ? { toolName: suggestion.toolName, input: suggestion.input }
      : suggestion.candidates
          .map((candidate) => ({
            kind: candidate.kind,
            pattern: candidate.initialPattern,
            ...(candidate.kind === "bash"
              ? {}
              : { context: candidate.context, pathMatch: candidate.pathMatch }),
          }))
          .sort((left, right) =>
            compareCodeUnits({
              left: stableJson({ value: left }),
              right: stableJson({ value: right }),
            }),
          );
  return stableJson({
    value: { profile: record.profile, kind: suggestion.kind, rule },
  });
}

/**
 * - `reviewed`: the user answered a prompt, and every answer agreed;
 * - `unreviewed`: only a posture or a missing UI decided;
 * - `conflicting`: some requests were allowed and others denied.
 */
export type DecisionSignal = "reviewed" | "unreviewed" | "conflicting";

export type DecisionGroup = {
  readonly key: string;
  readonly profile: string;
  readonly kind: PermissionRequestKind;
  readonly toolName: string;
  readonly suggestion: SuggestedRecord["suggestion"];
  /** Newest first. */
  readonly records: readonly DecisionRecord[];
  readonly outcomes: Readonly<Partial<Record<DecisionOutcome, number>>>;
  /** How many requests were refused, including saved deny rules. */
  readonly denied: number;
  readonly sessions: number;
  readonly signal: DecisionSignal;
};

type DecisionAudit = {
  /** Most requests first. */
  readonly groups: readonly DecisionGroup[];
  /** Requests that cannot become rules, newest first. */
  readonly unsuggestable: readonly DecisionRecord[];
  readonly dismissedCount: number;
};

function suggestedRecords({
  records,
}: {
  readonly records: readonly DecisionRecord[];
}): SuggestedRecord[] {
  return records.flatMap((record) =>
    record.suggestion.kind === "none"
      ? []
      : [{ ...record, suggestion: record.suggestion }],
  );
}

export function auditDecisions({
  records,
  dismissed,
}: {
  readonly records: readonly DecisionRecord[];
  readonly dismissed: ReadonlySet<string>;
}): DecisionAudit {
  const newestFirst = [...records].sort((left, right) =>
    compareCodeUnits({ left: right.time, right: left.time }),
  );
  const grouped = new Map<string, SuggestedRecord[]>();
  for (const record of suggestedRecords({ records: newestFirst })) {
    const key = groupKey({ record });
    grouped.set(key, [...(grouped.get(key) ?? []), record]);
  }
  const groups: DecisionGroup[] = [];
  let dismissedCount = 0;
  for (const [key, members] of grouped) {
    if (dismissed.has(key)) {
      dismissedCount += 1;
      continue;
    }
    const newest = members[0];
    const outcomes: Partial<Record<DecisionOutcome, number>> = {};
    for (const { outcome } of members)
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    const denied = members.filter((member) => isDeniedOutcome(member)).length;
    groups.push({
      key,
      profile: newest.profile,
      kind: newest.kind,
      toolName: newest.toolName,
      suggestion: newest.suggestion,
      records: members,
      outcomes,
      denied,
      sessions: new Set(members.map(({ sessionId }) => sessionId)).size,
      signal:
        denied > 0 && denied < members.length
          ? "conflicting"
          : members.some(({ source }) => source === "user")
            ? "reviewed"
            : "unreviewed",
    });
  }
  groups.sort(
    (left, right) =>
      right.records.length - left.records.length ||
      compareCodeUnits({
        left: right.records[0].time,
        right: left.records[0].time,
      }),
  );
  return {
    groups,
    unsuggestable: newestFirst.filter(
      ({ suggestion }) => suggestion.kind === "none",
    ),
    dismissedCount,
  };
}

function dismissedFile(): string {
  return path.join(decisionLogLocation().directory, dismissedFileName);
}

export function readDismissedGroups(): ReadonlySet<string> {
  const { directory, root } = decisionLogLocation();
  if (!checkPrivateDirectory({ root, directory, label, create: false }))
    return new Set();
  const file = dismissedFile();
  const contents = readPrivateFile({
    file,
    label,
    maxBytes: dismissedMaxBytes,
  });
  if (contents === undefined) return new Set();
  return new Set(
    parseOrThrow({
      unverifiedData: JSON.parse(contents),
      schema: dismissedSchema,
      message: `Invalid dismissed decision groups: ${file}`,
    }).groups,
  );
}

export function dismissDecisionGroup({ key }: { readonly key: string }): void {
  const { directory, root } = decisionLogLocation();
  checkPrivateDirectory({ root, directory, label, create: true });
  const file = dismissedFile();
  const contents = JSON.stringify({
    v: 1,
    groups: [...new Set([...readDismissedGroups(), key])],
  } satisfies Static<typeof dismissedSchema>);
  if (Buffer.byteLength(contents, "utf8") > dismissedMaxBytes)
    throw new Error(
      `Dismissed decision groups would exceed ${dismissedMaxBytes} bytes: ${file}`,
    );
  writePrivateFile({ file, label, contents });
}
