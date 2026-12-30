/** The custom-tool decision and how its untrusted request is displayed. */
import {
  displayPath,
  matchesGlobPattern,
  type PathPolicyState,
} from "../shell/pathPolicy";
import { resolveCustomToolPaths } from "../shell/toolPath";
import {
  customToolNameError,
  type CustomToolRule,
  type Decision,
  type ProfilePolicy,
  type Rule,
} from "../policyHelpers";
import {
  chooseMostSpecific,
  customToolMatchSpecificity,
  rankMatchingRules,
  type RankedItem,
} from "../ruleSpecificity";
import { terminalSafeText } from "./terminalText";
import type {
  ImplicitAskDecision,
  PathArgumentRole,
  ReadPathContext,
  WritePathContext,
} from "../policyHelpers";
import { decidePath, decidePathScope } from "./pathDecision";
import {
  appendPolicySteering,
  denialReasons,
  reachedPathHeading,
} from "./messages";

export function rankCustomToolRules(
  input: string,
  rules: readonly CustomToolRule[],
): RankedItem<CustomToolRule>[] {
  const parsedInput = safeJsonParse(input) ?? input;
  return rankMatchingRules(
    rules,
    (rule) => customToolRuleMatches(rule, parsedInput),
    (rule) => customToolMatchSpecificity(rule.match),
  );
}

export function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/**
 * Read an exact custom tool key without consulting Object.prototype, so tool
 * names such as `constructor` resolve to their own rules or to none. A
 * reserved name (`bash`, the path tools) holds no custom-tool rules: when
 * another component owns such a tool, only implicit ASK decides it.
 */
export function customToolRules({
  policy,
  toolName,
}: {
  readonly policy: ProfilePolicy;
  readonly toolName: string;
}): readonly CustomToolRule[] {
  if (customToolNameError({ name: toolName }) !== undefined) return [];
  return Object.hasOwn(policy.tools, toolName)
    ? (policy.tools[toolName] ?? [])
    : [];
}

const customToolRequestMaximumKeys = 50;
const customToolRequestMaximumValueLength = 400;

function terminalSafeJson({ value }: { readonly value: unknown }): string {
  return terminalSafeText({ text: JSON.stringify(value) ?? String(value) });
}

/**
 * Every top-level argument on its own line, each value compact and truncated
 * in place, so no argument can push another out of view.
 */
function formatCustomToolRequest({
  input,
}: {
  readonly input: unknown;
}): string {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return truncateCustomToolValue({
      text: terminalSafeJson({ value: input }),
    });
  const entries = Object.entries(input);
  const shown = entries.slice(0, customToolRequestMaximumKeys).map(
    ([key, value]) =>
      `${terminalSafeJson({ value: key })}: ${truncateCustomToolValue({
        text: terminalSafeJson({ value }),
      })}`,
  );
  const omitted = entries.length - shown.length;
  return [
    ...shown,
    ...(omitted > 0
      ? [`… ${omitted} more key${omitted === 1 ? "" : "s"} omitted`]
      : []),
  ].join("\n");
}

function truncateCustomToolValue({ text }: { readonly text: string }): string {
  if (text.length <= customToolRequestMaximumValueLength) return text;
  const omitted = text.length - customToolRequestMaximumValueLength;
  return `${text.slice(0, customToolRequestMaximumValueLength)}… [${omitted} chars omitted]`;
}

/** The custom-tool rule stage: the most specific matching rule, else ASK. */
export function decideCustomTool({
  input,
  rules,
}: {
  readonly input: unknown;
  readonly rules: readonly CustomToolRule[];
}): { decision: Decision; rule?: CustomToolRule } {
  const winner = chooseMostSpecific(
    rules,
    (rule) => customToolRuleMatches(rule, input),
    (rule) => customToolMatchSpecificity(rule.match),
  );
  return { decision: winner?.item.decision ?? "ask", rule: winner?.item };
}

function customToolRuleMatches(rule: CustomToolRule, input: unknown): boolean {
  if (!rule.match) return true;
  return Object.entries(rule.match).every(([propertyPath, pattern]) => {
    const read = readInputPropertyPath(input, propertyPath);
    return (
      read.kind === "found" &&
      matchesGlobPattern(pattern, matchableInputValue(read.value))
    );
  });
}

/**
 * Reads a dotted property path from tool input; an array segment is an
 * index, as the rule editor writes it. `missing` covers an object without
 * the own property and an `undefined` or `null` before the last segment;
 * `blocked` covers a primitive, or an array without that index, which the
 * call supplied but which cannot hold the named property. A
 * last-segment `undefined` or `null` is found: rule matching sees it as
 * today, and path annotations treat it as omitted.
 */
function readInputPropertyPath(
  input: unknown,
  propertyPath: string,
):
  | { readonly kind: "found"; readonly value: unknown }
  | { readonly kind: "missing" }
  | { readonly kind: "blocked" } {
  let value = input;
  for (const part of propertyPath.split(".")) {
    if (value === undefined || value === null) return { kind: "missing" };
    if (typeof value !== "object") return { kind: "blocked" };
    if (!Object.hasOwn(value, part))
      return Array.isArray(value) ? { kind: "blocked" } : { kind: "missing" };
    value = Reflect.get(value, part);
  }
  return { kind: "found", value };
}

function matchableInputValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** One path an annotated argument value may open, and its decision (D15). */
type AnnotatedPathDecision = {
  readonly argument: string;
  readonly role: PathArgumentRole;
  /** Absolute, resolved against the call's working directory. */
  readonly path: string;
  readonly decision: ReturnType<typeof decidePath>;
};

/** A custom-tool call's complete decision, before any prompt. */
export type CustomToolCallDecision =
  | {
      readonly kind: "deny";
      /** The complete block reason, including policy steering. */
      readonly reason: string;
      /** Annotated arguments the call omits or passes as null: no path rule checked them. */
      readonly absentArguments: readonly AnnotatedArgument[];
    }
  | {
      readonly kind: "allow";
      /** Annotated arguments the call omits or passes as null: no path rule checked them. */
      readonly absentArguments: readonly AnnotatedArgument[];
    }
  | {
      readonly kind: "ask";
      /** The ASK rule that matched; absent for the implicit ASK. */
      readonly rule: CustomToolRule | undefined;
      /** Whether the custom-tool rules (or implicit ASK) ask, not only paths. */
      readonly customAsks: boolean;
      /** Annotated arguments whose path rules ask. */
      readonly askPaths: readonly AnnotatedPathDecision[];
      /** Annotated arguments the call omits or passes as null: no path rule checked them. */
      readonly absentArguments: readonly AnnotatedArgument[];
      /** False when the tool has no path annotation (D15). */
      readonly pathProtected: boolean;
    };

/** An annotated argument key and the role its values are decided in. */
type AnnotatedArgument = {
  readonly argument: string;
  readonly role: PathArgumentRole;
};

/** The context each annotation role is decided in. */
const pathArgumentContexts = {
  readPath: "read",
  writePath: "write",
} as const satisfies {
  readonly [Role in PathArgumentRole]: Role extends "readPath"
    ? ReadPathContext
    : WritePathContext;
};

/**
 * Every annotated argument's values, and the first one that is not a path
 * (a non-string, or a string or array that cannot hold a dotted key's next
 * segment). Keys are property paths, dotted as in custom-tool `match`. An
 * omitted or `null` argument means the tool's own default, which the agent
 * cannot choose: it carries no path and is reported as absent. Path
 * annotations are best-effort; they check only the paths a call passes.
 */
function annotatedPathValues({
  annotations,
  input,
}: {
  readonly annotations: Readonly<Record<string, PathArgumentRole>>;
  readonly input: unknown;
}): {
  readonly values: ReadonlyArray<AnnotatedArgument & { value: string }>;
  readonly absent: readonly AnnotatedArgument[];
  /** The first annotated argument that is not a path, if any. */
  readonly notPath: AnnotatedArgument | undefined;
} {
  const values: Array<AnnotatedArgument & { value: string }> = [];
  const absent: AnnotatedArgument[] = [];
  let notPath: AnnotatedArgument | undefined;
  for (const [argument, role] of Object.entries(annotations)) {
    const read = readInputPropertyPath(input, argument);
    if (read.kind === "blocked") {
      notPath ??= { argument, role };
      continue;
    }
    const value = read.kind === "found" ? read.value : undefined;
    if (value === undefined || value === null) {
      absent.push({ argument, role });
      continue;
    }
    const items: readonly unknown[] = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (typeof item === "string")
        values.push({ argument, role, value: item });
      else notPath ??= { argument, role };
    }
  }
  return { values, absent, notPath };
}

/**
 * The custom-tool gate's decision (D15): path and protected-path rules for
 * every annotated argument, then the most specific custom-tool rule, with
 * an unmatched call resolved by the profile's implicit-ASK decision.
 */
export function decideCustomToolCall({
  pathState,
  toolName,
  input,
  policy,
  implicitAskDecision,
  cwd,
  startupCwd,
  scopeRules,
}: {
  /** The session's loaded path policies (`loadPathPolicies`). */
  readonly pathState: PathPolicyState;
  readonly toolName: string;
  readonly input: unknown;
  readonly policy: ProfilePolicy;
  readonly implicitAskDecision: ImplicitAskDecision;
  /** Resolves relative annotated paths, as for Pi's path tools. */
  readonly cwd: string;
  /** The session root relative rule patterns resolve against. */
  readonly startupCwd: string;
  /**
   * A subagent's declared write scope (PI_SUBAGENT_PERMISSIBLE_GLOBS): an
   * annotated write path outside it is denied, as for Pi's write tools.
   */
  readonly scopeRules?: readonly Rule[];
}): CustomToolCallDecision {
  const annotations =
    policy.toolPathArguments !== undefined &&
    Object.hasOwn(policy.toolPathArguments, toolName)
      ? policy.toolPathArguments[toolName]
      : undefined;
  const annotated = annotations
    ? annotatedPathValues({ annotations, input })
    : { values: [], absent: [], notPath: undefined };
  const absentArguments = annotated.absent;
  if (annotated.notPath)
    return {
      kind: "deny",
      reason: denialReasons.annotatedArgumentNotPath({
        toolName,
        ...annotated.notPath,
      }),
      absentArguments,
    };
  const resolved = annotated.values.flatMap(({ argument, role, value }) =>
    resolveCustomToolPaths({ pathState, requestedPath: value, cwd }).map(
      (path) => ({ argument, role, path }),
    ),
  );
  if (scopeRules !== undefined)
    for (const { role, path } of resolved) {
      if (role !== "writePath") continue;
      const scoped = decidePathScope({
        pathState,
        policy,
        context: pathArgumentContexts[role],
        path,
        startupCwd,
        scopeRules,
      });
      if (scoped.decision !== "allow")
        return {
          kind: "deny",
          reason: appendPolicySteering({
            reason: denialReasons.outsideSubagentScope({
              toolName,
              displayedPath: displayPath(path, startupCwd),
            }),
            rules: [scoped.rule],
          }),
          absentArguments,
        };
    }
  const pathDecisions = resolved.map(
    ({ argument, role, path }): AnnotatedPathDecision => ({
      argument,
      role,
      path,
      decision: decidePath({
        pathState,
        policy,
        context: pathArgumentContexts[role],
        path,
        startupCwd,
      }),
    }),
  );
  const deniedPath = pathDecisions.find(
    ({ decision }) => decision.decision === "deny",
  );
  if (deniedPath)
    return {
      kind: "deny",
      reason: appendPolicySteering({
        reason: denialReasons.annotatedPathPolicy({
          toolName,
          argument: deniedPath.argument,
          displayedPath: displayPath(deniedPath.path, startupCwd),
        }),
        rules: [deniedPath.decision.rule],
      }),
      absentArguments,
    };

  const { decision, rule } = decideCustomTool({
    input,
    rules: customToolRules({ policy, toolName }),
  });
  if (decision === "deny")
    return {
      kind: "deny",
      reason: appendPolicySteering({
        reason: denialReasons.customToolPolicy({ toolName }),
        rules: [rule],
      }),
      absentArguments,
    };
  // A missing match falls back to ASK, but no durable rule can truthfully
  // represent that fallback. Resolve it through runtime metadata instead.
  if (decision === "ask" && !rule && implicitAskDecision === "deny")
    return {
      kind: "deny",
      reason: denialReasons.customToolImplicitAskDenied({ toolName }),
      absentArguments,
    };
  const customAllows =
    decision === "allow" || (!rule && implicitAskDecision === "allow");
  const askPaths = pathDecisions.filter(
    ({ decision: pathDecision }) => pathDecision.decision === "ask",
  );
  if (customAllows && askPaths.length === 0)
    return { kind: "allow", absentArguments };
  return {
    kind: "ask",
    rule: customAllows ? undefined : rule,
    customAsks: !customAllows,
    askPaths,
    absentArguments,
    pathProtected: annotations !== undefined,
  };
}

/** The text of a custom-tool ASK, from its decision (D15 path lines). */
export function formatCustomToolAskMessage({
  toolName,
  input,
  decision,
}: {
  readonly toolName: string;
  readonly input: unknown;
  readonly decision: Extract<CustomToolCallDecision, { kind: "ask" }>;
}): string {
  const lines: string[] = [];
  if (decision.rule)
    lines.push(
      `${terminalSafeText({ text: toolName })} matched a custom tool policy requiring confirmation.`,
    );
  else if (decision.customAsks)
    lines.push(
      `${terminalSafeText({ text: toolName })} has no matching custom tool policy.`,
    );
  for (const {
    argument,
    role,
    path,
    decision: pathDecision,
  } of decision.askPaths)
    lines.push(
      `Path argument '${terminalSafeText({ text: argument })}' (${role}): ${terminalSafeText({ text: path })}${
        pathDecision.reachedPath === path
          ? ""
          : `\n  ${reachedPathHeading} ${terminalSafeText({ text: pathDecision.reachedPath })}`
      }\n  Matched: ${terminalSafeText({ text: pathDecision.matchPath })}`,
    );
  for (const absent of decision.absentArguments)
    lines.push(
      absentAnnotatedArgumentNotice({
        argument: terminalSafeText({ text: absent.argument }),
        role: absent.role,
      }),
    );
  if (!decision.pathProtected)
    lines.push(
      noPathProtectionNotice({
        toolName: terminalSafeText({ text: toolName }),
      }),
    );
  return [...lines, "", "Request:", formatCustomToolRequest({ input })].join(
    "\n",
  );
}

/** Shown for each annotated argument a call omits or passes as null (D15). */
export function absentAnnotatedArgumentNotice({
  argument,
  role,
}: AnnotatedArgument): string {
  return `Path argument '${argument}' (${role}) is omitted or null: no path rule checked it, so the tool's own default applies.`;
}

/** The fixed lead-in of every no-path-protection notice. */
export const noPathProtectionPrefix = "No path protection: ";

/** Shown in every ASK for a tool without path annotations (D15). */
export function noPathProtectionNotice({
  toolName,
}: {
  readonly toolName: string;
}): string {
  return `${noPathProtectionPrefix}${toolName} has no path annotations, so path and protected-path rules do not check its arguments.`;
}
