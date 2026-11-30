import path from "node:path";
import { isDateDisplayArguments } from "./parse";
import {
  parse,
  type Command,
  type ParseError,
  type Redirect,
  type RedirectOperator,
  type Word,
  type WordPart,
} from "unbash";

type ShellTokenKind =
  | "ambiguous"
  | "filesystem-reference"
  | "redirection-target"
  | "pattern"
  | "repository-object"
  | "proven-non-path"
  | "dynamic";

type ClassifiedShellToken = {
  kind: ShellTokenKind;
  /** Absent means conservative write-capable access. */
  access?: "read" | "write";
  value: string;
  dynamicRole?: "argument" | "filesystem-reference" | "redirection-target";
  pos: number;
  end: number;
  command?: string;
};

export type ShellClassification = {
  tokens: ClassifiedShellToken[];
  errors: ParseError[];
  cwdChange?: string;
};

const gitObjectSubcommands = new Set([
  "show",
  "diff",
  "log",
  "blame",
  "rev-parse",
  "rev-list",
  "merge-base",
  "cat-file",
  "ls-tree",
  "show-branch",
  "for-each-ref",
  "name-rev",
  "describe",
  "branch",
  "tag",
  "stash",
  "symbolic-ref",
  "diff-tree",
]);
const readerCommands = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "sed",
  "nl",
  "sort",
  "wc",
  "file",
]);
const packageManagerCommands = new Set(["npm", "pnpm", "yarn"]);
const fileRedirectOperators = new Set<RedirectOperator>([
  ">",
  ">>",
  "<",
  "<>",
  ">&",
  ">|",
  "&>",
  "&>>",
]);

/**
 * AST-backed shell operand classifier.
 *
 * This deliberately separates shell syntax from command semantics. Unbash
 * identifies words, nested commands, and redirections; the small adapters
 * below identify arguments whose meaning is specific to Git or ripgrep.
 */
export type ShellClassificationOptions = {
  /** Static subcommands established by the active command policy. */
  subcommands?: readonly string[];
};

export function classifyShell(
  command: string,
  options: ShellClassificationOptions = {},
): ShellClassification {
  const script = parse(command);
  const tokens: ClassifiedShellToken[] = [];

  walkAst(script, (node) => {
    if (isCommand(node))
      tokens.push(...classifyCommandTokens(node, options.subcommands));
  });

  return {
    tokens: tokens.sort((left, right) => left.pos - right.pos),
    errors: script.errors ?? [],
    cwdChange: topLevelCdTarget(script.commands[0]?.command),
  };
}

export function classifyCommandTokens(
  command: Command,
  subcommands: readonly string[] = [],
): ClassifiedShellToken[] {
  const commandName = staticWordValue(command.name);
  const tokens = command.suffix.map((word) =>
    classifyArgument(word, commandName),
  );
  for (const redirect of command.redirects) {
    const token = classifyRedirect(redirect);
    if (token) tokens.push(token);
  }

  if (isRipgrepCommand({ command })) {
    classifyRipgrepArguments({ command, tokens });
  }
  if (commandName === "git") classifyGitArguments(command.suffix, tokens);
  if (
    commandName === "date" &&
    isDateDisplayArguments({
      words: command.suffix,
    })
  ) {
    for (const token of tokens.slice(0, command.suffix.length)) {
      token.kind = "proven-non-path";
    }
  }
  if (commandName === "printf") {
    classifyPrintfArguments({ words: command.suffix, tokens });
  }
  if (commandName === "cd") classifyCdTarget(command.suffix, tokens);
  if (commandName && readerCommands.has(commandName)) {
    classifyReaderArguments(commandName, command.suffix, tokens);
  }
  if (commandName && packageManagerCommands.has(commandName)) {
    classifyPackageManagerArguments(commandName, command.suffix, tokens);
  }
  if (commandName && path.basename(commandName) === "go") {
    classifyGoArguments(command.suffix, tokens);
  }
  if (commandName === "mise") classifyMiseArguments(command.suffix, tokens);
  classifyPolicySubcommand(command.suffix, tokens, subcommands);
  if (commandName === "find") classifyFindArguments(command.suffix, tokens);

  return tokens;
}

/**
 * ripgrep 15's options that take a value, by what the value is (from
 * `rg --help`). A short option's value may be attached (`-A3`) or be the
 * next word; a long option's follows `=` or is the next word.
 */
const ripgrepValueOptions = [
  { kind: "pattern", short: ["e"], long: ["regexp"] },
  { kind: "pattern-file", short: ["f"], long: ["file"] },
  { kind: "ignore-file", short: [], long: ["ignore-file"] },
  { kind: "glob", short: ["g"], long: ["glob", "iglob", "pre-glob"] },
  {
    kind: "value",
    short: ["A", "B", "C", "E", "M", "d", "j", "m", "r", "t", "T"],
    long: [
      "after-context",
      "before-context",
      "color",
      "colors",
      "context",
      "context-separator",
      "dfa-size-limit",
      "encoding",
      "engine",
      "field-context-separator",
      "field-match-separator",
      "generate",
      "hostname-bin",
      "hyperlink-format",
      "max-columns",
      "max-count",
      "max-depth",
      "max-filesize",
      "path-separator",
      "pre",
      "regex-size-limit",
      "replace",
      "sort",
      "sortr",
      "threads",
      "type",
      "type-add",
      "type-clear",
      "type-not",
    ],
  },
] as const satisfies readonly {
  readonly kind: string;
  readonly short: readonly string[];
  readonly long: readonly string[];
}[];

type RipgrepValueOption = (typeof ripgrepValueOptions)[number];

/** Long options after which every positional word is a search path. */
const ripgrepPatternlessOptions: ReadonlySet<string> = new Set([
  "files",
  "type-list",
]);

/**
 * What one argument of a ripgrep call is:
 * - `executable`: `rg` itself, after `command`;
 * - `option`: a flag, or an option carrying a non-path value (`-A3`);
 * - `value`: an option's separate non-path value, or `-` (stdin);
 * - `pattern`: the search pattern or a glob, possibly attached (`--glob=x`);
 * - `pattern-file`: a file rg reads patterns or ignore rules from, which
 *   it does not search;
 * - `path`: a search path;
 * - `options-end`: the `--` after which every word is positional;
 * - `unknown`: a word only known when the shell expands it, whose role
 *   depends on that expansion.
 */
type RipgrepArgumentRole =
  | "executable"
  | "option"
  | "value"
  | "pattern"
  | "pattern-file"
  | "path"
  | "options-end"
  | "unknown";

export type RipgrepArgument = {
  readonly word: Word;
  /** Its index in the command's suffix. */
  readonly index: number;
  readonly role: RipgrepArgumentRole;
  /** The static text it names: an attached option value, or the word. */
  readonly value: string | undefined;
};

/** The role of an option's value, separate or attached. */
const ripgrepValueRoles = {
  pattern: "pattern",
  "pattern-file": "pattern-file",
  "ignore-file": "pattern-file",
  glob: "pattern",
  value: "value",
} as const satisfies Record<RipgrepValueOption["kind"], RipgrepArgumentRole>;

/** Executable names ripgrep runs under. */
const ripgrepNames: ReadonlySet<string | undefined> = new Set([
  "rg",
  "ripgrep",
]);

/**
 * How many suffix words precede the arguments of a ripgrep call (those
 * naming the executable after `command`); undefined when `command` does not
 * run ripgrep.
 */
function ripgrepArgumentOffset({
  command,
}: {
  readonly command: Command;
}): number | undefined {
  const words = [command.name, ...command.suffix].map(staticWordValue);
  const executable = words.findIndex((word) => word !== "command");
  return ripgrepNames.has(words[executable]) ? executable : undefined;
}

/** Whether `command` runs ripgrep, directly or through `command`. */
export function isRipgrepCommand({
  command,
}: {
  readonly command: Command;
}): boolean {
  return ripgrepArgumentOffset({ command }) !== undefined;
}

function ripgrepValueOption({
  name,
  form,
}: {
  readonly name: string;
  readonly form: "short" | "long";
}): RipgrepValueOption | undefined {
  return ripgrepValueOptions.find((option) =>
    option[form].some((candidate: string) => candidate === name),
  );
}

/**
 * Each argument of a ripgrep call with its role, read as rg 15 reads its
 * command line: option values by `ripgrepValueOptions`, the first
 * positional word as the pattern unless `-e`, `-f` or `--files` supplies
 * or removes it, and every other positional word as a search path. Throws
 * when `command` does not run ripgrep.
 */
export function ripgrepArguments({
  command,
}: {
  readonly command: Command;
}): readonly RipgrepArgument[] {
  const offset = ripgrepArgumentOffset({ command });
  if (offset === undefined)
    throw new Error(
      `ripgrepArguments needs a ripgrep command, not ${JSON.stringify(command.name?.text)}`,
    );
  const read: (RipgrepArgument | { readonly positional: number })[] = [];
  let pending: RipgrepValueOption | undefined;
  let optionsEnded = false;
  let patternGiven = false;
  for (const [index, word] of command.suffix.entries()) {
    const value = staticWordValue(word);
    const argument = (
      role: RipgrepArgumentRole,
      named: string | undefined = value,
    ): RipgrepArgument => ({ word, index, role, value: named });
    if (index < offset) {
      read.push(argument("executable"));
    } else if (pending !== undefined) {
      read.push(argument(ripgrepValueRoles[pending.kind]));
      pending = undefined;
    } else if (
      optionsEnded ||
      value === undefined ||
      value === "-" ||
      !value.startsWith("-")
    ) {
      read.push({ positional: index });
    } else if (value === "--") {
      read.push(argument("options-end"));
      optionsEnded = true;
    } else if (value.startsWith("--")) {
      const [name, ...attached] = value.slice(2).split("=");
      const option = ripgrepValueOption({ name, form: "long" });
      if (ripgrepPatternlessOptions.has(name)) patternGiven = true;
      if (option?.kind === "pattern" || option?.kind === "pattern-file")
        patternGiven = true;
      if (option === undefined) read.push(argument("option"));
      else if (attached.length === 0) {
        pending = option;
        read.push(argument("option"));
      } else
        read.push(
          argument(
            option.kind === "value" ? "option" : ripgrepValueRoles[option.kind],
            attached.join("="),
          ),
        );
    } else {
      // A cluster of short flags: the first that takes a value takes the
      // rest of the word, or the next word when nothing follows it.
      const flags = [...value.slice(1)];
      const at = flags.findIndex(
        (flag) =>
          ripgrepValueOption({ name: flag, form: "short" }) !== undefined,
      );
      const option =
        at < 0
          ? undefined
          : ripgrepValueOption({ name: flags[at], form: "short" });
      const attached = flags.slice(at + 1).join("");
      if (option?.kind === "pattern" || option?.kind === "pattern-file")
        patternGiven = true;
      if (option === undefined) read.push(argument("option"));
      else if (attached === "") {
        pending = option;
        read.push(argument("option"));
      } else
        read.push(
          argument(
            option.kind === "value" ? "option" : ripgrepValueRoles[option.kind],
            attached,
          ),
        );
    }
  }
  let patternSeen = patternGiven;
  let endSeen = false;
  return read.map((entry): RipgrepArgument => {
    if (!("positional" in entry)) {
      endSeen ||= entry.role === "options-end";
      return entry;
    }
    const word = command.suffix[entry.positional];
    const value = staticWordValue(word);
    const argument = (role: RipgrepArgumentRole): RipgrepArgument => ({
      word,
      index: entry.positional,
      role,
      value,
    });
    if (!patternSeen) {
      patternSeen = true;
      // Before `--`, an expansion may be an option that moves the pattern.
      return argument(value === undefined && !endSeen ? "unknown" : "pattern");
    }
    if (value === undefined) return argument("unknown");
    return argument(value === "-" ? "value" : "path");
  });
}

/**
 * Every directory a ripgrep call may search: its cwd (`.`, which rg
 * searches when no path is given) and each search path, as spelled.
 * `undefined` when a word's role or value is only known once the shell
 * expands it.
 */
export function ripgrepSearchRoots({
  command,
}: {
  readonly command: Command;
}): readonly string[] | undefined {
  const args = ripgrepArguments({ command });
  if (args.some((argument) => argument.role === "unknown")) return undefined;
  return [
    ".",
    ...args.flatMap((argument) =>
      argument.role === "path" && argument.value !== undefined
        ? [argument.value]
        : [],
    ),
  ];
}

/** Sets each ripgrep argument's token kind from its role. */
function classifyRipgrepArguments({
  command,
  tokens,
}: {
  readonly command: Command;
  readonly tokens: ClassifiedShellToken[];
}): void {
  for (const argument of ripgrepArguments({ command })) {
    const token = tokens[argument.index];
    const dynamic = token.kind === "dynamic";
    switch (argument.role) {
      case "option":
        break;
      case "executable":
      case "value":
      case "options-end":
        if (dynamic) token.dynamicRole = "argument";
        else token.kind = "proven-non-path";
        break;
      case "pattern":
        if (dynamic) token.dynamicRole = "argument";
        tokens[argument.index] = {
          ...token,
          kind: "pattern",
          value: argument.value ?? token.value,
        };
        break;
      case "pattern-file":
      case "path":
        if (dynamic) token.dynamicRole = "filesystem-reference";
        else
          tokens[argument.index] = {
            ...token,
            kind: "filesystem-reference",
            value: argument.value ?? token.value,
          };
        break;
      case "unknown":
        break;
    }
  }
}

// printf consumes format/data, not filenames. Leave variable-assignment and
// unknown option forms conservative. Only simple variable expansions are
// exempted: complex expansions may execute nested commands or evaluate code.
function classifyPrintfArguments({
  words,
  tokens,
}: {
  words: Word[];
  tokens: ClassifiedShellToken[];
}): void {
  const first = staticWordValue(words[0]);
  if (first === undefined || (first.startsWith("-") && first !== "--")) return;
  for (const [index, word] of words.entries()) {
    // Unproven forms retain their original classification and remain gated.
    if ((word.parts ?? []).every((part) => isPrintfDataPart({ part }))) {
      const token = tokens[index];
      if (token.kind === "dynamic") token.dynamicRole = "argument";
      else token.kind = "proven-non-path";
    }
  }
}

function isPrintfDataPart({ part }: { part: WordPart }): boolean {
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
    case "SimpleExpansion":
      return true;
    case "DoubleQuoted":
    case "LocaleString":
      return part.parts.every((child) => isPrintfDataPart({ part: child }));
    default:
      return false;
  }
}

function classifyArgument(
  word: Word,
  command: string | undefined,
): ClassifiedShellToken {
  const dynamic = isDynamicWord(word);
  const value = dynamic ? word.text : word.value;
  if (value === "--") {
    return {
      kind: "proven-non-path",
      value,
      pos: word.pos,
      end: word.end,
      command,
    };
  }
  return {
    kind: dynamic
      ? "dynamic"
      : isFlagLikeToken(value)
        ? "proven-non-path"
        : "ambiguous",
    value,
    dynamicRole: undefined,
    pos: word.pos,
    end: word.end,
    command,
  };
}

/**
 * Without per-command option schemas, a static dash-prefixed word is treated
 * as a flag unless it carries a path-shaped value. Pure clusters (-la), long
 * flags (--all), and options with non-path values (--format=%H) are flags;
 * attached or =-joined values containing a path fragment (-I/usr/include,
 * --output=~/x, --output=.env) stay ambiguous so the gate asks instead of
 * silently skipping a possible path operand. Attached short-option values
 * without a path separator (-o.env) cannot be recognized generically and
 * remain a known gap.
 */
function isFlagLikeToken(value: string): boolean {
  if (!value.startsWith("-")) return false;
  const candidate = value.includes("=")
    ? value.slice(value.indexOf("=") + 1)
    : value;
  return !(
    candidate.includes("/") ||
    candidate.startsWith("~") ||
    candidate.startsWith(".")
  );
}

function classifyCdTarget(words: Word[], tokens: ClassifiedShellToken[]): void {
  const targetIndex = words.findIndex((word, index) => {
    const value = staticWordValue(word);
    return value === undefined
      ? tokens[index]?.kind === "dynamic"
      : !value.startsWith("-");
  });
  if (targetIndex >= 0 && tokens[targetIndex]?.kind === "ambiguous") {
    tokens[targetIndex].kind = "filesystem-reference";
    return;
  }
  if (targetIndex >= 0 && tokens[targetIndex]?.kind === "dynamic") {
    tokens[targetIndex].dynamicRole = "filesystem-reference";
    return;
  }
  if (
    (words[0] && staticWordValue(words[0]) === "-") ||
    words.some((word) => staticWordValue(word) === "-")
  ) {
    const dashIndex = words.findIndex((word) => staticWordValue(word) === "-");
    if (dashIndex >= 0) {
      tokens[dashIndex] = {
        ...tokens[dashIndex],
        kind: "dynamic",
        dynamicRole: "filesystem-reference",
      };
    }
  }
}

function topLevelCdTarget(node: unknown): string | undefined {
  if (!isCommand(node) || staticWordValue(node.name) !== "cd") return undefined;
  for (const word of node.suffix) {
    const value = staticWordValue(word);
    if (value !== undefined && !value.startsWith("-")) return value;
  }
  return "~";
}

function classifyGitArguments(
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  let subcommand: string | undefined;
  let afterDoubleDash = false;
  let diffNoIndex = false;
  const revisionSeparatorIndex = words.findIndex(
    (word) => staticWordValue(word) === "--",
  );

  for (let index = 0; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    if (!value) {
      if (
        (afterDoubleDash || diffNoIndex) &&
        tokens[index]?.kind === "dynamic"
      ) {
        tokens[index].dynamicRole = "filesystem-reference";
      }
      continue;
    }

    // hash-object reads filenames, not revisions or Git option values.
    // After --, even option-looking filenames must remain path-gated.
    if (
      subcommand === "hash-object" &&
      (afterDoubleDash || !value.startsWith("-"))
    ) {
      tokens[index].kind = "filesystem-reference";
      continue;
    }

    if (value === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!subcommand && !value.startsWith("-")) {
      subcommand = value;
      tokens[index].kind = "proven-non-path";
      continue;
    }

    if (value === "-c") {
      const configToken = tokens[index + 1];
      if (configToken?.kind === "ambiguous") {
        configToken.kind = "proven-non-path";
      }
      index++;
      continue;
    }

    const detachedGitValueOptions = new Set([
      "--max-count",
      "--format",
      "--pretty",
      "--abbrev",
      "--since",
      "--until",
      "--author",
      "--grep",
      "--sort",
    ]);
    if (detachedGitValueOptions.has(value)) {
      tokens[index].kind = "proven-non-path";
      const optionValue = tokens[index + 1];
      if (optionValue?.kind === "ambiguous") {
        optionValue.kind = "proven-non-path";
      } else if (optionValue?.kind === "dynamic") {
        optionValue.dynamicRole = "argument";
      }
      index++;
      continue;
    }

    if (value === "-C" || value === "--git-dir" || value === "--work-tree") {
      const pathToken = tokens[index + 1];
      if (pathToken?.kind === "ambiguous") {
        pathToken.kind = "filesystem-reference";
      } else if (pathToken?.kind === "dynamic") {
        pathToken.dynamicRole = "filesystem-reference";
      }
      index++;
      continue;
    }

    if (value.startsWith("--git-dir=") || value.startsWith("--work-tree=")) {
      const separator = value.indexOf("=");
      tokens[index] = {
        ...tokens[index],
        kind: "filesystem-reference",
        value: value.slice(separator + 1),
      };
      continue;
    }

    if (
      [
        "--max-count=",
        "--format=",
        "--pretty=",
        "--abbrev=",
        "--since=",
        "--until=",
        "--author=",
        "--grep=",
        "--sort=",
      ].some((prefix) => value.startsWith(prefix))
    ) {
      tokens[index].kind = "proven-non-path";
      continue;
    }

    if (subcommand === "diff" && value === "--no-index") {
      diffNoIndex = true;
      tokens[index].kind = "proven-non-path";
      continue;
    }

    if (afterDoubleDash || diffNoIndex) {
      if (tokens[index].kind === "dynamic") {
        tokens[index].dynamicRole = "filesystem-reference";
      } else if (tokens[index].kind === "ambiguous") {
        tokens[index].kind = "filesystem-reference";
      }
      continue;
    }

    if (
      subcommand &&
      gitObjectSubcommands.has(subcommand) &&
      tokens[index].kind === "ambiguous" &&
      (looksLikeGitObjectSpec(value) ||
        looksLikeGitRevision(value) ||
        // Without a separator, an unresolved range can fall back to a filename.
        (["diff", "log", "rev-list"].includes(subcommand) &&
          index < revisionSeparatorIndex &&
          looksLikeGitRevisionRange({ value })))
    ) {
      tokens[index].kind = "repository-object";
      continue;
    }
  }

  if (subcommand === "config") {
    classifyGitConfigReadArguments(words, tokens);
  }
  if (subcommand === "merge-tree") {
    classifyReadOnlyMergeTreeArguments(words, tokens);
  }
}

function classifyGitConfigReadArguments(
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  const readActions = new Set(["--get", "--get-regexp"]);
  let readActionSeen = false;

  for (let index = 1; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    const token = tokens[index];
    if (!value || !token) continue;

    if (value === "--file") {
      const pathToken = tokens[index + 1];
      if (pathToken?.kind === "dynamic") {
        pathToken.dynamicRole = "filesystem-reference";
      } else if (pathToken) {
        pathToken.kind = "filesystem-reference";
      }
      index++;
      continue;
    }
    if (value.startsWith("--file=")) {
      tokens[index] = {
        ...token,
        kind: "filesystem-reference",
        value: value.slice("--file=".length),
      };
      continue;
    }
    if (value === "--blob") {
      const objectToken = tokens[index + 1];
      if (objectToken?.kind === "ambiguous") {
        objectToken.kind = "repository-object";
      }
      index++;
      continue;
    }
    if (value.startsWith("--blob=")) {
      tokens[index] = {
        ...token,
        kind: "repository-object",
        value: value.slice("--blob=".length),
      };
      continue;
    }
    if (readActions.has(value)) {
      readActionSeen = true;
      continue;
    }
    if (
      readActionSeen &&
      token.kind === "ambiguous" &&
      !value.startsWith("-")
    ) {
      token.kind = "proven-non-path";
    }
  }
}

function classifyReadOnlyMergeTreeArguments(
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  const values = words.map(staticWordValue);
  if (values.includes("--write-tree")) return;

  const optionsWithValues = new Set([
    "--merge-base",
    "--strategy-option",
    "-X",
  ]);
  const operandIndexes: number[] = [];
  for (let index = 1; index < values.length; index++) {
    const value = values[index];
    if (!value) continue;
    if (optionsWithValues.has(value)) {
      index++;
      continue;
    }
    if (!value.startsWith("-")) operandIndexes.push(index);
  }

  // The three-tree form is the explicitly read-only/trivial merge mode.
  // Two-tree mode may write a merged tree object, so leave its operands gated.
  if (!values.includes("--trivial-merge") && operandIndexes.length < 3) return;

  for (const index of operandIndexes) {
    const value = values[index];
    const token = tokens[index];
    if (
      value &&
      token?.kind === "ambiguous" &&
      (looksLikeGitObjectSpec(value) || looksLikeGitRevision(value))
    ) {
      token.kind = "repository-object";
    }
  }
}

// Each supported option has command-specific semantics. Unsupported forms ask;
// in particular cat -n numbers lines and never consumes the following filename.
function classifyProvenReader({
  command,
  words,
  tokens,
}: {
  command: string;
  words: Word[];
  tokens: ClassifiedShellToken[];
}): void {
  const flags =
    command === "cat"
      ? /^-[benstuvAET]+$/
      : command === "ls"
        ? /^-[aAbBcCdDfFgGhHiklLmnoOpPqQrRsStTuUvVwWxX1]+$/
        : command === "head"
          ? /^-[qv]+$/
          : command === "tail"
            ? /^-[fqvFr]+$/
            : command === "wc"
              ? /^-[clmwL]+$/
              : command === "file"
                ? /^-[bhiLNPsvz]+$/
                : /^-p$/;
  let options = true;
  for (let index = 0; index < words.length; index++) {
    const token = tokens[index];
    const value = staticWordValue(words[index]);
    if (options && value === "--") {
      token.kind = "proven-non-path";
      options = false;
      continue;
    }
    if (options && value?.startsWith("-") && value !== "-") {
      if (
        (command === "head" || command === "tail") &&
        ["-n", "-c", "--lines", "--bytes"].includes(value)
      ) {
        const count = staticWordValue(words[index + 1]);
        if (count !== undefined && /^[+-]?\d+[bBkKmMgG]?$/.test(count)) {
          token.kind = "proven-non-path";
          tokens[++index].kind = "proven-non-path";
          continue;
        }
      } else if (
        flags.test(value) ||
        ((command === "head" || command === "tail") &&
          (/^-\d+$/.test(value) ||
            /^(?:-[nc]|--(?:lines|bytes)=)[+-]?\d+[bBkKmMgG]?$/.test(value)))
      ) {
        token.kind = "proven-non-path";
        continue;
      }
      token.kind = "ambiguous";
      continue;
    }
    // BSD readers stop option processing at the first operand. Treat all
    // subsequent words as paths rather than assuming GNU option permutation.
    options = false;
    token.access = "read";
    if (token.kind === "dynamic") token.dynamicRole = "filesystem-reference";
    else token.kind = "filesystem-reference";
  }
}

function classifyReaderArguments(
  command: string,
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  if (["ls", "cat", "head", "tail", "nl", "wc", "file"].includes(command)) {
    classifyProvenReader({ command, words, tokens });
    return;
  }
  let sedProgramSeen = command !== "sed";
  for (let index = 0; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    const token = tokens[index];
    if (!token) continue;

    if (value === "-e" || value === "--expression") {
      const program = tokens[index + 1];
      if (program) program.kind = "proven-non-path";
      sedProgramSeen = true;
      index++;
      continue;
    }
    if (
      command !== "sed" &&
      ["-n", "--lines", "-c", "--bytes"].includes(value ?? "")
    ) {
      const optionValue = tokens[index + 1];
      if (optionValue) optionValue.kind = "proven-non-path";
      index++;
      continue;
    }
    if (value?.startsWith("-")) continue;
    if (!sedProgramSeen) {
      token.kind = "proven-non-path";
      sedProgramSeen = true;
      continue;
    }
    if (token.kind === "dynamic") token.dynamicRole = "filesystem-reference";
    else token.kind = "filesystem-reference";
  }
}

// A script name is a package.json key, not a filesystem operand — but only
// the word directly after run/run-script is the script name. Words after
// shortcuts like `npm test` are arguments forwarded to the script and may be
// paths, so they stay gated. Directory options change where the package
// manager operates, so their values remain gated paths.
const packageManagerScriptCommands = new Set(["run", "run-script"]);
const packageManagerDirectoryOptions = new Set([
  "--prefix",
  "--dir",
  "-C",
  "--cwd",
]);
const packageManagerAttachedDirectoryOptions = [
  "--prefix=",
  "--dir=",
  "--cwd=",
];

function classifyPackageManagerArguments(
  executableName: string,
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  let subcommandName: string | undefined;
  let scriptNameSeen = false;
  for (let index = 0; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    const token = tokens[index];
    if (!token || value === undefined) continue;

    const attached = packageManagerAttachedDirectoryOptions.find((prefix) =>
      value.startsWith(prefix),
    );
    if (attached) {
      tokens[index] = {
        ...token,
        kind: "filesystem-reference",
        value: value.slice(attached.length),
      };
      continue;
    }

    if (packageManagerDirectoryOptions.has(value)) {
      token.kind = "proven-non-path";
      const directory = tokens[index + 1];
      if (directory) {
        if (directory.kind === "dynamic") {
          directory.dynamicRole = "filesystem-reference";
        } else {
          directory.kind = "filesystem-reference";
        }
      }
      index++;
      continue;
    }

    if (value.startsWith("-")) continue;

    if (!subcommandName) {
      subcommandName = value;
      token.kind = "proven-non-path";
      continue;
    }

    if (
      (executableName === "npm" ||
        executableName === "pnpm" ||
        executableName === "yarn") &&
      packageManagerScriptCommands.has(subcommandName) &&
      !scriptNameSeen
    ) {
      scriptNameSeen = true;
      if (token.kind === "dynamic") token.dynamicRole = "argument";
      else if (token.kind === "ambiguous") token.kind = "proven-non-path";
    }
  }
}

/**
 * The shell AST establishes token boundaries but cannot know a program's CLI
 * grammar. The active policy does: a literal second word in a command rule is
 * a declared subcommand. Mark only that one word as syntax; every subsequent
 * operand remains conservatively path-checked unless a dedicated adapter
 * understands it.
 */
// Go package and module arguments name packages/modules, not filesystem
// operands. In particular, `./...` is a Go package pattern, while
// `example.com/module@version` is a module query. Keep the small set of Go
// flags that explicitly name filesystem locations subject to path policy.
function classifyGoArguments(
  words: Word[],
  tokens: ClassifiedShellToken[],
  start = 0,
): void {
  let subcommandSeen = false;
  for (let index = start; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    const token = tokens[index];
    if (!value || !token) continue;

    if (value === "-C" || value === "-o") {
      token.kind = "proven-non-path";
      const operand = tokens[index + 1];
      if (operand) {
        if (operand.kind === "dynamic") {
          operand.dynamicRole = "filesystem-reference";
        } else {
          operand.kind = "filesystem-reference";
        }
      }
      index++;
      continue;
    }
    if (value.startsWith("-C=") || value.startsWith("-o=")) {
      const separator = value.indexOf("=");
      tokens[index] = {
        ...token,
        kind: "filesystem-reference",
        value: value.slice(separator + 1),
      };
      continue;
    }

    if (!subcommandSeen && !value.startsWith("-")) {
      subcommandSeen = true;
    }
    if (token.kind === "dynamic") token.dynamicRole = "argument";
    else token.kind = "proven-non-path";
  }
}

// `mise where <tool>` queries mise's tool registry; its tool name is not a
// filesystem operand. `mise exec -- go …` passes argv to Go rather than mise,
// so apply the Go adapter to the trailing words. Other mise subcommands remain
// conservatively classified.
function classifyMiseArguments(
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  const subcommandIndex = words.findIndex((word) => {
    const value = staticWordValue(word);
    return value !== undefined && !value.startsWith("-");
  });
  if (subcommandIndex < 0) return;

  const subcommand = staticWordValue(words[subcommandIndex]);
  if (subcommand === "where") {
    for (let index = subcommandIndex; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.kind === "dynamic") token.dynamicRole = "argument";
      else token.kind = "proven-non-path";
    }
    return;
  }
  if (subcommand !== "exec" && subcommand !== "x") return;

  const nextIndex = subcommandIndex + 1;
  const executableIndex =
    staticWordValue(words[nextIndex]) === "--" ? nextIndex + 1 : nextIndex;
  if (
    staticWordValue(words[executableIndex]) !== "go" ||
    !tokens[executableIndex]
  ) {
    return;
  }

  tokens[subcommandIndex].kind = "proven-non-path";
  tokens[executableIndex].kind = "proven-non-path";
  classifyGoArguments(words, tokens, executableIndex + 1);
}

function classifyPolicySubcommand(
  words: Word[],
  tokens: ClassifiedShellToken[],
  subcommands: readonly string[],
): void {
  for (let index = 0; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    const token = tokens[index];
    if (!value || !token || value.startsWith("-")) continue;
    if (subcommands.includes(value) && token.kind === "ambiguous") {
      token.kind = "proven-non-path";
    }
    return;
  }
}

function classifyFindArguments(
  words: Word[],
  tokens: ClassifiedShellToken[],
): void {
  const pathValueActions = new Set([
    "-fprint",
    "-fprint0",
    "-fprintf",
    "-files0-from",
  ]);
  const provenValuePredicates = new Set([
    "-maxdepth",
    "-mindepth",
    "-type",
    "-xtype",
    "-name",
    "-iname",
    "-path",
    "-ipath",
    "-regex",
    "-iregex",
    "-user",
    "-group",
    "-size",
    "-perm",
  ]);
  let expressionStarted = false;
  const readOperands: ClassifiedShellToken[] = [];
  let proven = true;

  for (let index = 0; index < words.length; index++) {
    const value = staticWordValue(words[index]);
    const token = tokens[index];
    if (!token || value === undefined) {
      proven = false;
      continue;
    }

    if (value.startsWith("-") || value === "!" || value === "(") {
      if (
        !pathValueActions.has(value) &&
        !provenValuePredicates.has(value) &&
        ![
          "-print",
          "-print0",
          "-a",
          "-and",
          "-o",
          "-or",
          "-not",
          "!",
          "(",
        ].includes(value)
      )
        proven = false;
      expressionStarted = true;
      token.kind = proven ? "proven-non-path" : "ambiguous";
      const operand = tokens[index + 1];
      if (pathValueActions.has(value) && operand) {
        if (operand.kind === "dynamic") {
          operand.dynamicRole = "filesystem-reference";
        } else {
          operand.kind = "filesystem-reference";
        }
        operand.access = value === "-files0-from" ? "read" : "write";
        index++;
        if (value === "-fprintf") {
          const format = tokens[index + 1];
          if (format) {
            format.kind = "proven-non-path";
            index++;
          }
        }
      } else if (provenValuePredicates.has(value) && operand) {
        operand.kind = "proven-non-path";
        index++;
      }
      continue;
    }

    if (!expressionStarted) {
      if (token.kind === "dynamic") token.dynamicRole = "filesystem-reference";
      else token.kind = "filesystem-reference";
      readOperands.push(token);
    } else if (value === ")") {
      token.kind = "proven-non-path";
    } else {
      proven = false;
    }
    // Unknown/mutating/executing expressions keep starting roots write-gated.
  }
  if (proven) for (const token of readOperands) token.access = "read";
}

function classifyRedirect(
  redirect: Redirect,
): ClassifiedShellToken | undefined {
  if (!fileRedirectOperators.has(redirect.operator) || !redirect.target)
    return undefined;

  const value = staticWordValue(redirect.target);
  if (redirect.operator === ">&" && value && /^&?(?:\d+|-)$/.test(value))
    return undefined;

  const dynamic = isDynamicWord(redirect.target);
  return {
    kind: dynamic ? "dynamic" : "redirection-target",
    value: dynamic ? redirect.target.text : redirect.target.value,
    dynamicRole: dynamic ? "redirection-target" : undefined,
    pos: redirect.target.pos,
    end: redirect.target.end,
  };
}

function staticWordValue(word: Word | undefined): string | undefined {
  return word && !isDynamicWord(word) ? word.value : undefined;
}

function isDynamicWord(word: Word): boolean {
  return word.parts?.some(isDynamicPart) ?? false;
}

function isDynamicPart(part: WordPart): boolean {
  switch (part.type) {
    case "Literal":
    case "SingleQuoted":
    case "AnsiCQuoted":
      return false;
    case "DoubleQuoted":
    case "LocaleString":
      return part.parts.some(isDynamicPart);
    default:
      return true;
  }
}

function looksLikeGitObjectSpec(value: string): boolean {
  const separator = value.indexOf(":");
  if (separator <= 0 || separator >= value.length - 1) return false;
  const leftSide = value.slice(0, separator);
  return looksLikeGitRevision(leftSide) && !isExplicitPathShapedValue(value);
}

function looksLikeGitRevisionRange({ value }: { value: string }): boolean {
  const match = /^(.*?)\.{2,3}(.*?)$/.exec(value);
  if (!match) return false;
  const [, left, right] = match;
  return (
    Boolean(left || right) &&
    [left, right].every(
      (endpoint) =>
        endpoint === "" ||
        (!isExplicitPathShapedValue(endpoint) &&
          looksLikeGitRevision(endpoint)),
    )
  );
}

function looksLikeGitRevision(value: string): boolean {
  return (
    /^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD)(?:[~^].*)?$/.test(
      value,
    ) ||
    /^[0-9a-f]{7,40}(?:[~^].*)?$/.test(value) ||
    /^stash@\{\d+\}$/.test(value) ||
    /^[^/:]+@\{[^}]+\}$/.test(value) ||
    /^refs\/.+/.test(value) ||
    /^[^/:]+(?:[~^].*)$/.test(value)
  );
}

function isExplicitPathShapedValue(value: string): boolean {
  const colon = value.indexOf(":");
  const leftSide = colon >= 0 ? value.slice(0, colon) : value;
  return (
    leftSide.startsWith("./") ||
    leftSide.startsWith("../") ||
    leftSide.startsWith("/") ||
    leftSide.startsWith("~/")
  );
}

function isCommand(value: unknown): value is Command {
  return isRecord(value) && value.type === "Command";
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

  // Unbash's Word implementation exposes parsed parts through a prototype
  // getter, so Object.values() alone does not reach nested substitutions.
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
