import {
  parse,
  type ArithmeticFor,
  type Command,
  type CommandExpansionPart,
  type For,
  type Pipeline,
  type Select,
  type While,
  type Word,
  type WordPart,
} from "unbash";

export function shellQuote({ value }: { readonly value: string }): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Characters the shell expands as a glob in an unquoted word. */
const shellWildcard = /[*?[]/;

/**
 * Whether `value` contains a character the shell would expand as a glob.
 * Quoting is not visible in a plain string, so a quoted literal also
 * counts.
 */
export function hasShellWildcard({
  value,
}: {
  readonly value: string;
}): boolean {
  return shellWildcard.test(value);
}

/** A simple command in a shell command, and its offset there. */
export type ShellCommandEntry = {
  readonly pos: number;
  readonly text: string;
  /** For retry guidance only; never used to match the original call. */
  readonly withoutOutputRedirects?: string;
};

/** Every simple command, in source order, with its offset. */
export function extractShellCommandEntries(
  command: string,
): ShellCommandEntry[] {
  const script = parse(command);
  const commands: ShellCommandEntry[] = [];
  walkAst(script, (node) => {
    if (!isCommand(node)) return;
    const firstRedirect = node.redirects[0];
    const wordEnd = Math.max(
      node.name?.end ?? node.pos,
      ...node.prefix.map(({ end }) => end),
      ...node.suffix.map(({ end }) => end),
    );
    const trailingOutputRedirects =
      firstRedirect &&
      node.redirects.every(
        ({ pos, operator }) =>
          pos >= wordEnd &&
          [">", ">>", ">&", ">|", "&>", "&>>"].includes(operator),
      );
    commands.push({
      pos: node.pos,
      text: command.slice(node.pos, node.end).trim(),
      withoutOutputRedirects: trailingOutputRedirects
        ? command.slice(node.pos, firstRedirect.pos).trim()
        : undefined,
    });
  });
  return commands
    .sort((left, right) => left.pos - right.pos)
    .filter(({ text }) => Boolean(text));
}

export function extractShellCommands(command: string): string[] {
  return extractShellCommandEntries(command).map(({ text }) => text);
}

export function splitShellCommands(command: string): string[] {
  return extractShellCommands(command);
}

export function extractCommandSubstitutions(command: string): string[] {
  const script = parse(command);
  const substitutions: Array<{ pos: number; value: string }> = [];
  walkAst(script, (node) => {
    if (isCommandExpansion(node) && node.script) {
      substitutions.push({
        pos: node.script.pos,
        value:
          node.inner ?? command.slice(node.script.pos, node.script.end).trim(),
      });
    }
  });
  return substitutions
    .sort((left, right) => left.pos - right.pos)
    .map(({ value }) => value);
}

export function isDateDisplayCommand({
  command,
}: {
  command: string;
}): boolean {
  const script = parse(command);
  const node = script.commands[0]?.command;
  return (
    !script.errors?.length &&
    script.commands.length === 1 &&
    isCommand(node) &&
    node.name !== undefined &&
    staticShellWord({ word: node.name }) === "date" &&
    isDateDisplayArguments({
      words: node.suffix,
    })
  );
}

/** Build scripts are trusted project code; only ordinary build/test and
 * discovery arguments are preauthorized. Unknown flags/actions require approval. */
export function isXcodeDevelopmentCommand({
  command,
}: {
  command: string;
}): boolean {
  const script = parse(command);
  const node = script.commands[0]?.command;
  if (
    script.errors?.length ||
    script.commands.length !== 1 ||
    !isCommand(node) ||
    !node.name ||
    staticShellWord({ word: node.name }) !== "xcodebuild"
  )
    return false;
  const words = node.suffix.map((word) => staticLiteralShellWord({ word }));
  const actions = [
    "build",
    "test",
    "build-for-testing",
    "test-without-building",
    "-version",
    "-list",
    "-showBuildSettings",
  ];
  if (!words[0] || !actions.includes(words[0])) return false;
  const valuedOptions = new Set([
    "-project",
    "-workspace",
    "-scheme",
    "-configuration",
    "-sdk",
    "-destination",
    "-destination-timeout",
    "-derivedDataPath",
    "-resultBundlePath",
    "-parallel-testing-enabled",
    "-maximum-concurrent-test-simulator-destinations",
    "-testPlan",
  ]);
  const flags = new Set([
    "-quiet",
    "-verbose",
    "-json",
    "-disableAutomaticPackageResolution",
    "-skipPackageUpdates",
  ]);
  for (let index = 1; index < words.length; index++) {
    const word = words[index];
    if (!word) return false;
    if (flags.has(word)) continue;
    if (!valuedOptions.has(word)) return false;
    const value = words[++index];
    if (!value || value.startsWith("-")) return false;
  }
  return true;
}

export function shellCommandWords(command: string): string[] {
  const script = parse(command);
  const node = script.commands[0]?.command;
  if (!isCommand(node)) return [];
  return [node.name, ...node.suffix]
    .filter((word): word is Word => word !== undefined)
    .map((word) => (isDynamicWord({ word }) ? word.text : word.value));
}

export type ShellWords = readonly (string | undefined)[];

// Only current-time display: never positional dates, file operands, unknown
// options, or dynamic words. The optional format must be the final argument.
export function isDateDisplayArguments({
  words,
}: {
  words: readonly Word[];
}): boolean {
  const arguments_ = words.map((word) => staticLiteralShellWord({ word }));
  let index = 0;
  if (arguments_[index] === "-u") index++;
  if (index === arguments_.length) return true;
  return (
    index === arguments_.length - 1 &&
    arguments_[index]?.startsWith("+") === true
  );
}

function staticLiteralShellWord({ word }: { word: Word }): string | undefined {
  return isDynamicWord({ word }) ||
    (word.parts === undefined &&
      hasActivePathnamePattern({ text: word.text })) ||
    (word.parts ?? []).some(
      (part) =>
        part.type === "Literal" &&
        hasActivePathnamePattern({ text: part.text }),
    )
    ? undefined
    : word.value;
}

function hasActivePathnamePattern({ text }: { text: string }): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if ("*?[".includes(text[index])) return true;
  }
  return false;
}

export type ShellExecutable =
  | { status: "resolved"; executable: string; arguments_: ShellWords }
  | { status: "not-executable" }
  | { status: "unknown" }
  | { status: "unknown-executable" };

export type ShellComposition = ReturnType<typeof collectShellComposition>;

/**
 * Describes shell constructs that change how command inputs are composed.
 * Command words are present only when their value is statically known.
 */
export function shellComposition({
  command,
}: {
  command: string;
}): ShellComposition {
  return collectShellComposition({ script: parse(command) });
}

/** Resolves supported shell wrappers to the executable they invoke. */
export function shellExecutable({
  words,
}: {
  words: ShellWords;
}): ShellExecutable {
  return resolveShellExecutable({ words, index: 0 });
}

function collectShellComposition({ script }: { script: unknown }) {
  const commands: ShellWords[] = [];
  let hasLoop = false;
  let hasPipeline = false;

  walkAst(script, (node) => {
    if (isCommand(node)) {
      commands.push(
        [node.name, ...node.suffix].map((word) =>
          word === undefined ? undefined : staticShellWord({ word }),
        ),
      );
    } else if (isPipeline(node) && node.operators.length > 0) {
      hasPipeline = true;
    } else if (
      isFor(node) ||
      isArithmeticFor(node) ||
      isWhile(node) ||
      isSelect(node)
    ) {
      hasLoop = true;
    }
  });

  return { commands, hasLoop, hasPipeline };
}

function resolveShellExecutable({
  words,
  index,
}: {
  words: ShellWords;
  index: number;
}): ShellExecutable {
  const word = words[index];
  if (word === undefined) return { status: "unknown" };

  switch (executableName({ value: word })) {
    case "command":
      return resolveCommandWrapper({ words, index: index + 1 });
    case "env":
      return resolveEnvWrapper({ words, index: index + 1 });
    case "exec":
      return resolveExecWrapper({ words, index: index + 1 });
    case "builtin":
      return resolveBuiltinWrapper({ words, index: index + 1 });
    default:
      return {
        status: "resolved",
        executable: executableName({ value: word }),
        arguments_: words.slice(index + 1),
      };
  }
}

function resolveCommandWrapper({
  words,
  index,
}: {
  words: ShellWords;
  index: number;
}): ShellExecutable {
  let next = index;
  while (true) {
    const option = words[next];
    if (option === undefined) return { status: "unknown" };
    if (option === "--")
      return shellExecutable({ words: words.slice(next + 1) });
    if (!option.startsWith("-"))
      return shellExecutable({ words: words.slice(next) });
    if (!/^-[p]+$/.test(option)) {
      return /^-[vV]+$/.test(option)
        ? { status: "not-executable" }
        : { status: "unknown" };
    }
    next++;
  }
}

function resolveEnvWrapper({
  words,
  index,
}: {
  words: ShellWords;
  index: number;
}): ShellExecutable {
  let next = index;
  while (true) {
    const option = words[next];
    if (option === undefined) return { status: "unknown-executable" };
    if (option === "--")
      return shellExecutable({ words: words.slice(next + 1) });
    // env performs its own split-string parsing, whose quoting and escaping
    // semantics differ from the shell. Treat every such executable-producing
    // form as unknown rather than approximating it and potentially failing open.
    if (
      ["-S", "--split-string"].includes(option) ||
      option.startsWith("--split-string=") ||
      (option.startsWith("-S") && option !== "-S")
    )
      return { status: "unknown-executable" };
    if (isEnvironmentAssignment({ value: option })) {
      next++;
      continue;
    }
    if (["-i", "--ignore-environment", "-0", "--null"].includes(option)) {
      next++;
      continue;
    }
    if (["-u", "--unset", "-C", "--chdir"].includes(option)) {
      if (words[next + 1] === undefined) return { status: "unknown" };
      next += 2;
      continue;
    }
    if (option.startsWith("-")) return { status: "unknown-executable" };
    return shellExecutable({ words: words.slice(next) });
  }
}

function resolveExecWrapper({
  words,
  index,
}: {
  words: ShellWords;
  index: number;
}): ShellExecutable {
  let next = index;
  while (true) {
    const option = words[next];
    if (option === undefined) return { status: "unknown" };
    if (option === "--")
      return shellExecutable({ words: words.slice(next + 1) });
    if (["-c", "-l"].includes(option)) {
      next++;
      continue;
    }
    if (option === "-a") {
      if (words[next + 1] === undefined) return { status: "unknown" };
      next += 2;
      continue;
    }
    if (option.startsWith("-")) return { status: "unknown" };
    return shellExecutable({ words: words.slice(next) });
  }
}

function resolveBuiltinWrapper({
  words,
  index,
}: {
  words: ShellWords;
  index: number;
}): ShellExecutable {
  const option = words[index];
  if (option === undefined) return { status: "unknown" };
  if (option === "--")
    return shellExecutable({ words: words.slice(index + 1) });
  if (option === "-s")
    return shellExecutable({ words: words.slice(index + 1) });
  return option.startsWith("-")
    ? { status: "unknown" }
    : shellExecutable({ words: words.slice(index) });
}

function executableName({ value }: { value: string }): string {
  const slash = value.lastIndexOf("/");
  return slash === -1 ? value : value.slice(slash + 1);
}

function isEnvironmentAssignment({ value }: { value: string }): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
}

function staticShellWord({ word }: { word: Word }): string | undefined {
  return isDynamicWord({ word }) ? undefined : word.value;
}

export function normalizeCommandForDecision(command: string): string {
  let normalized = normalizeCommand(command)
    .replace(/^\(?\s*/, "")
    .replace(/\s*\)?$/, "")
    .replace(/^\{\s*/, "")
    .replace(/\s*\}$/, "");

  let changed = true;
  while (changed) {
    changed = false;
    const next = normalized.replace(
      /^(?:if|then|else|elif|do|while|until|time|command|builtin|env|exec|xargs)\s+/,
      "",
    );
    if (next !== normalized) {
      normalized = next;
      changed = true;
    }
  }
  return normalized;
}

export function matchesCommandPattern(
  pattern: string,
  command: string,
): boolean {
  const regex = new RegExp(
    `^${escapeRegExp(normalizeCommand(pattern))
      .replace(/\\\*/g, ".*")
      .replace(/\\\?/g, "[^\\s]")}$`,
  );
  return regex.test(command);
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function isCommand(value: unknown): value is Command {
  return isRecord(value) && value.type === "Command";
}

function isCommandExpansion(value: unknown): value is CommandExpansionPart {
  return isRecord(value) && value.type === "CommandExpansion";
}

function isPipeline(value: unknown): value is Pipeline {
  return isRecord(value) && value.type === "Pipeline";
}

function isFor(value: unknown): value is For {
  return isRecord(value) && value.type === "For";
}

function isArithmeticFor(value: unknown): value is ArithmeticFor {
  return isRecord(value) && value.type === "ArithmeticFor";
}

function isWhile(value: unknown): value is While {
  return isRecord(value) && value.type === "While";
}

function isSelect(value: unknown): value is Select {
  return isRecord(value) && value.type === "Select";
}

/** Whether the shell computes any part of `word` when it runs. */
export function isDynamicWord({ word }: { readonly word: Word }): boolean {
  return word.parts?.some((part) => isDynamicPart({ part })) ?? false;
}

/**
 * Whether the shell would expand a wildcard in `word`. A word without
 * parts is one unquoted literal; otherwise only its top-level literal parts
 * are unquoted. An escaped character (`aw\*`) is not distinguishable from
 * an unquoted one here, so it counts (an over-ask).
 */
export function hasUnquotedWildcard({
  word,
}: {
  readonly word: Word;
}): boolean {
  if (word.parts === undefined) return hasShellWildcard({ value: word.value });
  return word.parts.some(
    (part) =>
      part.type === "Literal" && hasShellWildcard({ value: part.value }),
  );
}

/**
 * A word the shell passes as exactly one fixed argument: no expansion, glob
 * or tilde. Unbash has no tilde part, so any `~` fails closed.
 */
function isLiteralWord({ word }: { readonly word: Word }): boolean {
  return (
    !word.text.includes("~") &&
    !isDynamicWord({ word }) &&
    !hasUnquotedWildcard({ word })
  );
}

/** A literal command's environment assignments and argv, as Bash passes them. */
export type LiteralInvocation = {
  readonly assignments: readonly string[];
  readonly argv: readonly string[];
};

/**
 * The invocation of a simple command whose every word is literal and that
 * nothing wraps or redirects, or undefined for any other node.
 */
function literalInvocation({
  node,
}: {
  readonly node: unknown;
}): LiteralInvocation | undefined {
  if (!isCommand(node) || !node.name || node.redirects.length > 0)
    return undefined;
  const assignments: string[] = [];
  for (const { name, value, array, index, append } of node.prefix) {
    if (
      name === undefined ||
      array !== undefined ||
      index !== undefined ||
      append ||
      (value !== undefined && !isLiteralWord({ word: value }))
    )
      return undefined;
    assignments.push(`${name}=${value?.value ?? ""}`);
  }
  const words = [node.name, ...node.suffix];
  if (!words.every((word) => isLiteralWord({ word }))) return undefined;
  const argv = words.map(({ value }) => value);
  // A wrapper the decision matcher strips (env, exec, xargs, ...) would
  // run a different program than the one a rule names.
  const probe = `${argv[0]} _`;
  return normalizeCommandForDecision(probe) === probe
    ? { assignments, argv }
    : undefined;
}

/** The one unredirected foreground command of a script, if it has one. */
function soleCommand({ command }: { readonly command: string }) {
  const script = parse(command);
  const [statement, ...rest] = script.commands;
  return script.errors?.length ||
    !statement ||
    rest.length > 0 ||
    statement.background ||
    statement.redirects.length > 0
    ? undefined
    : statement.command;
}

/**
 * The invocation a call runs when its shape may run outside the kernel
 * sandbox: a lone literal command, or `cd <one word> && <literal command>`.
 * No redirects at any level, no background jobs, no groups or wrappers, and
 * no sequencing that runs the command after `cd` fails. Where the `cd`
 * lands is left to the shared cwd tracker and the rule's `cwd`: a target
 * it cannot resolve leaves the cwd unknown, so no `cwd` rule allows.
 * Undefined for any other call.
 */
export function unsandboxedInvocation({
  command,
}: {
  readonly command: string;
}): LiteralInvocation | undefined {
  const node = soleCommand({ command });
  if (node?.type === "Command") return literalInvocation({ node });
  if (node?.type !== "AndOr" || node.operators.join() !== "&&")
    return undefined;
  const [cd, invocation] = node.commands;
  return isCommand(cd) &&
    cd.name?.value === "cd" &&
    cd.prefix.length === 0 &&
    cd.redirects.length === 0 &&
    cd.suffix.length === 1
    ? literalInvocation({ node: invocation })
    : undefined;
}

/**
 * A sandbox "off" rule pattern split into its fixed command and whether it
 * ends in ` -- *`, which accepts any further arguments after `--`. The
 * one definition of that tail, shared by the profile loader and matcher.
 */
export function splitUnsandboxedTail({
  pattern,
}: {
  readonly pattern: string;
}): { readonly command: string; readonly tail: boolean } {
  const tail = /(?:^|\s)-- \*$/.test(pattern);
  return { command: tail ? pattern.slice(0, -" *".length) : pattern, tail };
}

/**
 * A sandbox "off" rule pattern as one literal invocation, optionally ending
 * in a `--` argument followed by ` *` for any further arguments; undefined
 * when the pattern is not that.
 */
export function unsandboxedPattern({
  pattern,
}: {
  readonly pattern: string;
}):
  | { readonly invocation: LiteralInvocation; readonly tail: boolean }
  | undefined {
  const { command, tail } = splitUnsandboxedTail({ pattern });
  const invocation = literalInvocation({ node: soleCommand({ command }) });
  return invocation &&
    !invocation.argv[0]?.startsWith("-") &&
    (!tail || invocation.argv.at(-1) === "--")
    ? { invocation, tail }
    : undefined;
}

/**
 * Whether `invocation` runs exactly what a sandbox "off" rule names,
 * compared word by word rather than as normalized text: the same ordered
 * assignments and argv, plus any arguments after the rule's `--`.
 */
export function matchesUnsandboxedPattern({
  pattern,
  invocation,
}: {
  readonly pattern: string;
  readonly invocation: LiteralInvocation;
}): boolean {
  const rule = unsandboxedPattern({ pattern });
  if (!rule)
    throw new Error(
      `pi-guard: sandbox "off" pattern '${pattern}' is not one literal command`,
    );
  const fixed = rule.invocation.argv;
  return (
    rule.invocation.assignments.join("\0") ===
      invocation.assignments.join("\0") &&
    (rule.tail
      ? invocation.argv.length >= fixed.length
      : invocation.argv.length === fixed.length) &&
    fixed.every((word, index) => invocation.argv[index] === word)
  );
}

/**
 * A `$'…'` escape that unbash does not decode as Bash does. unbash's
 * `readAnsiCQuoted` (unbash 4.0.3) decodes exactly `\n \t \r \\ \' \" \a \b
 * \e \E \f \v` and keeps any other escape (`\x2f`, `\057`, `\cX`, `\u…`,
 * `\?`) as raw text that Bash would decode to something else.
 */
const ansiCEscapeUnbashKeepsRaw = /\\[^ntr\\'"abeEfv]/;

/**
 * Whether the shell computes `part` when it runs. A `$'…'` part counts when
 * it holds an escape unbash leaves undecoded, so its value would differ
 * from Bash's.
 */
function isDynamicPart({ part }: { readonly part: WordPart }): boolean {
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
      return false;
    case "AnsiCQuoted":
      return ansiCEscapeUnbashKeepsRaw.test(part.text);
    case "DoubleQuoted":
    case "LocaleString":
      return part.parts.some((inner) => isDynamicPart({ part: inner }));
    case "SimpleExpansion":
    case "ParameterExpansion":
    case "CommandExpansion":
    case "ArithmeticExpansion":
    case "ProcessSubstitution":
    case "ExtendedGlob":
    case "BraceExpansion":
      return true;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function walkAst(
  value: unknown,
  visit: (node: unknown) => void,
  seen = new WeakSet<object>(),
): void {
  if (!isRecord(value) || seen.has(value)) return;
  seen.add(value);
  visit(value);

  const wordParts = Reflect.get(value, "parts");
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

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.*]/g, "\\$&");
}
