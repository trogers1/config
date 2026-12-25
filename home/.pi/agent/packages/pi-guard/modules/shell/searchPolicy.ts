import { existsSync, statSync } from "node:fs";
import { parse, type Command } from "unbash";
import { isRipgrepCommand, ripgrepArguments } from "./classify";
import { shellQuote } from "./parse";
import {
  protectedSearchGlobs,
  ripgrepSearches,
  SearchExclusionError,
} from "./pathPolicy";
import { pathPatternSpecificity } from "../ruleSpecificity";
import type { ProtectedPathRule } from "../policyHelpers";

/**
 * Why a ripgrep call whose options end at a `--` after an expansion is
 * refused: the expansion may itself end the options or take `--` as its
 * value, so where exclusions stay options is unknown.
 */
export function unclearOptionsEndReason({
  command,
}: {
  readonly command: string;
}): string {
  return `Guard cannot place protected-path exclusions in the ripgrep call ${JSON.stringify(command)}: a word before its \`--\` is only known once the shell expands it, so which words ripgrep reads as options is unknown. Spell that word out, or drop the \`--\`.`;
}

// Exceptions are deliberately not injected as positive globs: ripgrep treats
// any positive --glob as a whitelist for implicit searches, which would hide
// every non-exception file. Explicitly named paths bypass glob filtering, so
// exception files remain searchable by naming them directly.
export function injectRipgrepProtectedPathGlobs({
  command,
  cwd,
  startupCwd,
  protectedPathRules,
}: {
  readonly command: string;
  /** The cwd the command starts in. */
  readonly cwd: string;
  readonly startupCwd: string;
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): { readonly command: string } | { readonly reason: string } {
  if (!protectedPathRules.some((rule) => rule.decision === "deny"))
    return { command };
  const calls = ripgrepCommandNodes({ command });
  if (calls.length === 0) return { command };

  // The Bash analysis supplies each call's cwd. A call it does not reach
  // follows an operand the gate denies, so the command never runs; it still
  // gets the exclusions that do not depend on a cwd.
  const searches = ripgrepSearches({ command, startupCwd, cwd });
  const insertions: Array<{ readonly at: number; readonly text: string }> = [];
  for (const call of calls) {
    const search = searches.find(
      (candidate) => candidate.pos === call.pos && candidate.end === call.end,
    );
    const knownCwd =
      search !== undefined && search.state.known ? search.state.cwd : undefined;
    let globs: readonly string[];
    try {
      globs = protectedSearchGlobs({
        roots: search?.roots,
        cwd: knownCwd,
        searchCwd: knownCwd,
        startupCwd,
        protectedPathRules,
      });
    } catch (error) {
      if (error instanceof SearchExclusionError)
        return { reason: error.message };
      throw error;
    }
    if (globs.length === 0) continue;
    // ripgrep applies later globs last and every --iglob after every
    // --glob, so exclusions placed after the caller's own (as --iglob, which
    // also catches other letter cases) cannot be re-included. They must
    // stay options: before the `--` that ends them, if any.
    const args = ripgrepArguments({ command: call });
    const end = args.findIndex((argument) => argument.role === "options-end");
    if (
      end >= 0 &&
      args.slice(0, end).some((argument) => argument.role === "unknown")
    )
      return {
        reason: unclearOptionsEndReason({
          command: command.slice(call.pos, call.end),
        }),
      };
    const text = globs
      .map((glob) => `--iglob ${shellQuote({ value: `!${glob}` })}`)
      .join(" ");
    insertions.push(
      end >= 0
        ? { at: args[end].word.pos, text: `${text} ` }
        : { at: call.end, text: ` ${text}` },
    );
  }

  let output = command;
  for (const insertion of insertions.sort(
    (left, right) => right.at - left.at,
  )) {
    output = `${output.slice(0, insertion.at)}${insertion.text}${output.slice(insertion.at)}`;
  }
  return { command: output };
}

function hasProtectedDeny({
  protectedPathRules,
}: {
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): boolean {
  return protectedPathRules.some((rule) => rule.decision === "deny");
}

/**
 * Why a built-in grep is refused when its path names several entries. Its one
 * exclusion glob is placed for one root, and Pi looks the root up again when
 * it searches, so it may search another.
 */
export function ambiguousGrepRootReason({
  roots,
}: {
  readonly roots: readonly string[];
}): string {
  return `grep denied because Pi reads its path as any of several existing names, and Guard can place protected-path exclusions for only one: ${roots.map((root) => JSON.stringify(root)).join(", ")}. Search with Bash + rg and the exact name instead.`;
}

/** Why a built-in grep's roots cannot take exclusions it needs, if so. */
export function grepRootDenial({
  roots,
  protectedPathRules,
}: {
  readonly roots: readonly string[];
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): string | undefined {
  return roots.length > 1 && hasProtectedDeny({ protectedPathRules })
    ? ambiguousGrepRootReason({ roots })
    : undefined;
}

export function injectGrepProtectedPathGlob({
  input,
  roots,
  cwd,
  searchCwd,
  startupCwd,
  protectedPathRules,
}: {
  readonly input: { glob?: string };
  /** Every path the tool could search, the one it searches now first. */
  readonly roots: readonly string[];
  /** The call's working directory. */
  readonly cwd: string;
  /**
   * The tool process's working directory: where ripgrep runs for a file
   * root. A directory root is searched from inside it (see below).
   */
  readonly searchCwd: string;
  readonly startupCwd: string;
  readonly protectedPathRules: readonly ProtectedPathRule[];
}): string | undefined {
  if (!hasProtectedDeny({ protectedPathRules })) return undefined;
  const rootDenial = grepRootDenial({ roots, protectedPathRules });
  if (rootDenial !== undefined) return rootDenial;
  const [root] = roots;
  if (root === undefined) throw new Error("A grep call has no search root");

  // Pi's built-in grep forwards one --glob to ripgrep, with the path
  // resolved against its cwd. Brace alternation lets that one argument
  // carry every profile-derived exclusion.
  // Pi's grep refuses a path that does not exist ("Path not found")
  // before it runs ripgrep, so a missing root is searched by nothing.
  // Pi's grep runs ripgrep inside a directory root and searches `.` there,
  // so model that call: ripgrep reports and matches --glob against paths
  // relative to the root. A file root is searched from the tool's cwd.
  const search = !existsSync(root)
    ? { roots: [], cwd, searchCwd }
    : statSync(root).isDirectory()
      ? { roots: ["."], cwd: root, searchCwd: root }
      : { roots: [root], cwd, searchCwd };
  let exclusion: string;
  try {
    exclusion = combinedExclusionGlob({
      globs: protectedSearchGlobs({
        ...search,
        startupCwd,
        protectedPathRules,
      }),
    });
  } catch (error) {
    if (error instanceof SearchExclusionError) return error.message;
    throw error;
  }
  if (!input.glob) {
    input.glob = exclusion;
    return undefined;
  }
  if (
    input.glob === exclusion ||
    isSafeSearchGlob(input.glob, protectedPathRules)
  )
    return undefined;

  return [
    "grep denied because its glob could include a path protected by the active profile.",
    "Pi's built-in grep forwards only one --glob to ripgrep, so a caller glob can re-include protected files. For filtered searches, use Bash + rg instead (for example, rg --glob '**/*.ts' 'PATTERN' .); pi-guard appends the protected exclusions automatically. Otherwise, search an explicit configured exception or omit glob to apply the profile-derived exclusions automatically.",
  ].join("\n\n");
}

function combinedExclusionGlob({
  globs,
}: {
  readonly globs: readonly string[];
}): string {
  return globs.length === 1 ? `!${globs[0]}` : `!{${globs.join(",")}}`;
}

function isSafeSearchGlob(
  glob: string,
  rules: readonly ProtectedPathRule[],
): boolean {
  if (glob.startsWith("!") || /[\[\]{}]/.test(glob)) return false;

  const exactAllow = rules.find(
    (rule) => rule.decision === "allow" && rule.pattern === glob,
  );
  if (exactAllow && exactAllowOutranksOverlappingDenies(exactAllow, rules)) {
    return true;
  }

  return !rules.some(
    (rule) =>
      rule.decision === "deny" && globPatternsOverlap(glob, rule.pattern),
  );
}

function exactAllowOutranksOverlappingDenies(
  allowRule: ProtectedPathRule,
  rules: readonly ProtectedPathRule[],
): boolean {
  const allowIndex = rules.indexOf(allowRule);
  const allowScore = pathPatternSpecificity(allowRule.pattern);

  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index];
    if (rule.decision !== "deny") continue;
    if (!globPatternsOverlap(allowRule.pattern, rule.pattern)) continue;

    const denyScore = pathPatternSpecificity(rule.pattern);
    if (compareRulePriority(allowScore, allowIndex, denyScore, index) <= 0) {
      return false;
    }
  }

  return true;
}

function compareRulePriority(
  leftScore: ReturnType<typeof pathPatternSpecificity>,
  leftIndex: number,
  rightScore: ReturnType<typeof pathPatternSpecificity>,
  rightIndex: number,
): number {
  if (leftScore.literalSegments !== rightScore.literalSegments) {
    return leftScore.literalSegments - rightScore.literalSegments;
  }
  if (leftScore.literalCharacters !== rightScore.literalCharacters) {
    return leftScore.literalCharacters - rightScore.literalCharacters;
  }
  return leftIndex - rightIndex;
}

function globPatternsOverlap(left: string, right: string): boolean {
  return pathPatternOverlap(left.replace(/^!/, ""), right.replace(/^!/, ""));
}

function pathPatternOverlap(left: string, right: string): boolean {
  const leftSegments = left.split("/");
  const rightSegments = right.split("/");
  const queue: Array<[number, number]> = [[0, 0]];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const [leftIndex, rightIndex] = queue.pop()!;
    const key = `${leftIndex}:${rightIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (
      leftIndex === leftSegments.length &&
      rightIndex === rightSegments.length
    ) {
      return true;
    }

    const leftSegment = leftSegments[leftIndex];
    const rightSegment = rightSegments[rightIndex];

    if (leftSegment === "**") {
      queue.push([leftIndex + 1, rightIndex]);
      if (rightSegment !== undefined) queue.push([leftIndex, rightIndex + 1]);
      continue;
    }
    if (rightSegment === "**") {
      queue.push([leftIndex, rightIndex + 1]);
      if (leftSegment !== undefined) queue.push([leftIndex + 1, rightIndex]);
      continue;
    }

    if (
      leftSegment !== undefined &&
      rightSegment !== undefined &&
      segmentPatternOverlap(leftSegment, rightSegment)
    ) {
      queue.push([leftIndex + 1, rightIndex + 1]);
    }
  }

  return false;
}

function segmentPatternOverlap(left: string, right: string): boolean {
  const queue: Array<[number, number]> = [[0, 0]];
  const seen = new Set<string>();

  while (queue.length > 0) {
    const [leftIndex, rightIndex] = queue.pop()!;
    const key = `${leftIndex}:${rightIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (leftIndex === left.length && rightIndex === right.length) return true;

    const leftChar = left[leftIndex];
    const rightChar = right[rightIndex];

    if (leftChar === "*") {
      queue.push([leftIndex + 1, rightIndex]);
      if (rightChar !== undefined && rightChar !== "/")
        queue.push([leftIndex, rightIndex + 1]);
      continue;
    }
    if (rightChar === "*") {
      queue.push([leftIndex, rightIndex + 1]);
      if (leftChar !== undefined && leftChar !== "/")
        queue.push([leftIndex + 1, rightIndex]);
      continue;
    }

    if (leftChar === undefined || rightChar === undefined) continue;
    if (leftChar === "?" || rightChar === "?" || leftChar === rightChar) {
      queue.push([leftIndex + 1, rightIndex + 1]);
    }
  }

  return false;
}

/** Every ripgrep call in `command`, nested ones included. */
function ripgrepCommandNodes({
  command,
}: {
  readonly command: string;
}): readonly Command[] {
  const calls: Command[] = [];
  walkAst(parse(command), (node) => {
    if (isCommandNode(node) && isRipgrepCommand({ command: node }))
      calls.push(node);
  });
  return calls;
}

function isCommandNode(value: unknown): value is Command {
  return isRecord(value) && value.type === "Command";
}

function walkAst(
  value: unknown,
  visit: (node: unknown) => void,
  seen = new WeakSet<object>(),
): void {
  if (!isRecord(value) || seen.has(value)) return;
  seen.add(value);
  visit(value);

  const wordParts: unknown = Reflect.get(value, "parts");
  if (Array.isArray(wordParts)) {
    for (const part of wordParts) walkAst(part, visit, seen);
  }

  for (const child of Object.values(value)) {
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, visit, seen);
    } else {
      walkAst(child, visit, seen);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
