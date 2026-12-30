import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolPathContext } from "../policyHelpers";
import { expandSessionHome, type PathPolicyState } from "./pathPolicy";

/** Unicode spaces a model may have typed as, or read from, plain ones. */
const unicodeSpaces = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

type Spell = (argument: { readonly text: string }) => string;

/** The spellings macOS gives names a model types otherwise, in Pi's order. */
const macSpellings: readonly Spell[] = [
  ({ text }) => text,
  ({ text }) => text.replace(/ (AM|PM)\./gi, "\u202F$1."),
  ({ text }) => text.normalize("NFD"),
  ({ text }) => text.replace(/'/g, "\u2019"),
  ({ text }) => text.normalize("NFD").replace(/'/g, "\u2019"),
];

function withPlainSpaces({ text }: { readonly text: string }): string {
  return text.replace(unicodeSpaces, " ");
}

/** Every spelling Pi tries, in order: the first is the text as given. */
const spellings: readonly Spell[] = [
  ...macSpellings,
  ...macSpellings.map(
    (spell): Spell =>
      ({ text }) =>
        spell({ text: withPlainSpaces({ text }) }),
  ),
];

/** One path argument, read under the session's loaded home. */
type PathRequest = {
  readonly pathState: PathPolicyState;
  readonly requestedPath: string;
  readonly cwd: string;
};

/**
 * The absolute path Pi reads `requestedPath` as, exactly as given: only `~`
 * and `~/` are expanded, and a `file://` URL is read as its path. Mirrors
 * `resolveToCwd` in Pi's `dist/core/tools/path-utils.js`, which Pi does not
 * export. `write` creates this path.
 */
function resolveGivenPath({
  pathState,
  requestedPath,
  cwd,
}: PathRequest): string {
  if (requestedPath.startsWith("file://"))
    return path.resolve(fileURLToPath(requestedPath));
  return path.resolve(
    cwd,
    expandSessionHome({ pathState, value: requestedPath }),
  );
}

/** `href` with every name in its path respelled, or undefined if malformed. */
function respelledUrl({
  href,
  spell,
}: {
  readonly href: string;
  readonly spell: Spell;
}): string | undefined {
  try {
    const url = new URL(href);
    url.pathname = url.pathname
      .split("/")
      .map((name) =>
        encodeURIComponent(spell({ text: decodeURIComponent(name) })).replace(
          /%3A/gi,
          ":",
        ),
      )
      .join("/");
    return url.href;
  } catch (error) {
    // Pi tries no other spelling of a malformed URL, only the URL as given.
    if (error instanceof TypeError || error instanceof URIError)
      return undefined;
    throw error;
  }
}

/** Where Pi looks for an existing entry, in order (Pi's `readCandidates`). */
function existingPathCandidates({
  pathState,
  requestedPath,
  cwd,
}: PathRequest): ReadonlySet<string> {
  const candidates = new Set([
    resolveGivenPath({ pathState, requestedPath, cwd }),
  ]);
  for (const spell of spellings) {
    const spelled = requestedPath.startsWith("file://")
      ? respelledUrl({ href: requestedPath, spell })
      : spell({ text: requestedPath });
    if (spelled !== undefined)
      candidates.add(
        resolveGivenPath({ pathState, requestedPath: spelled, cwd }),
      );
  }
  return candidates;
}

/**
 * What identifies the entry Pi's lookup stops at, or undefined if it goes on.
 * It stops at any entry (a dangling link included) and wherever asking fails
 * for another reason than absence.
 *
 * Hard links to one file are one entry: either name opens the same data, and
 * Pi edits in place. Hard links to one symlink are not, unless they share a
 * directory, since a relative target is resolved from there.
 */
function lookupStop({
  candidate,
}: {
  readonly candidate: string;
}): string | undefined {
  try {
    const stats = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (stats === undefined) return undefined;
    const entry = `${stats.dev}:${stats.ino}`;
    if (!stats.isSymbolicLink()) return entry;
    const parent = statSync(path.dirname(candidate), { bigint: true });
    return `${entry}:${parent.dev}:${parent.ino}`;
  } catch {
    return candidate;
  }
}

/**
 * Every distinct entry Pi's lookup could stop at, in its order. Pi opens the
 * first, but looks again when the tool runs: if that entry is gone by then
 * (a sibling call deleted it), it opens the next. Spellings the filesystem
 * reads as one name (NFC and NFD on APFS) are one entry, under the first.
 */
function existingPaths(request: PathRequest): readonly string[] {
  const entries = new Map<string, string>();
  for (const candidate of existingPathCandidates(request)) {
    const stop = lookupStop({ candidate });
    if (stop !== undefined && !entries.has(stop)) entries.set(stop, candidate);
  }
  return [...entries.values()];
}

/**
 * The absolute paths a Pi built-in tool could open for `requestedPath`, the
 * one it opens now first. `write` uses the path as given; the others need an
 * existing entry, so they open a spelling that names one, else the path as
 * given (which they report missing).
 */
export function resolveToolPaths({
  pathState,
  requestedPath,
  cwd,
  context,
}: PathRequest & {
  readonly context: ToolPathContext;
}): readonly string[] {
  const existing =
    context === "write" ? [] : existingPaths({ pathState, requestedPath, cwd });
  return existing.length > 0
    ? existing
    : [resolveGivenPath({ pathState, requestedPath, cwd })];
}

/**
 * The absolute paths a custom tool could open for an annotated argument. Guard
 * cannot see how the tool reads it, so this covers the path as given, the
 * reading Pi asked of custom tools before 1.11 (plain spaces, one leading `@`
 * dropped), and every existing entry Pi's own lookup finds for either.
 */
export function resolveCustomToolPaths({
  pathState,
  requestedPath,
  cwd,
}: PathRequest): readonly string[] {
  const readings = [
    requestedPath,
    withPlainSpaces({ text: requestedPath }).replace(/^@/, ""),
  ].map((reading) => ({ pathState, requestedPath: reading, cwd }));
  return [
    ...new Set([
      ...readings.map(resolveGivenPath),
      ...readings.flatMap(existingPaths),
    ]),
  ];
}
