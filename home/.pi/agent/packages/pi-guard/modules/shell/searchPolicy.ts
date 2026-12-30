import { parse, type Command } from "unbash";
import { isRipgrepCommand, ripgrepArguments } from "./classify";
import { shellQuote } from "./parse";
import {
  protectedSearchGlobs,
  ripgrepSearches,
  SearchExclusionError,
  type PathPolicyState,
} from "./pathPolicy";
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
  pathState,
  command,
  cwd,
  startupCwd,
  protectedPathRules,
}: {
  readonly pathState: PathPolicyState;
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
  const searches = ripgrepSearches({ pathState, command, startupCwd, cwd });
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
        pathState,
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
