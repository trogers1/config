import fs from "node:fs";
import path from "node:path";
import { isErrnoError } from "./errno";

/** Matches the kernel's symlink limit so a link loop fails loudly. */
const maximumLinkDepth = 40;

/**
 * Why a path could not be resolved; selects the guidance Guard gives.
 * `canonicalPath` never raises "wildcard": the shell layer does, for an
 * operand the shell would expand before the kernel applies `..`.
 */
type ResolutionReason = "loop" | "access" | "wildcard" | "other";

const reasonByCode: ReadonlyMap<string, ResolutionReason> = new Map([
  ["ELOOP", "loop"],
  ["EACCES", "access"],
  ["EPERM", "access"],
]);

function reasonForCode({ code }: { readonly code: string }): ResolutionReason {
  return reasonByCode.get(code) ?? "other";
}

/** A path whose filesystem target could not be determined. */
export class PathResolutionError extends Error {
  readonly filePath: string;
  readonly reason: ResolutionReason;

  constructor({
    filePath,
    cause,
    reason,
  }: {
    readonly filePath: string;
    readonly cause: Error;
    readonly reason: ResolutionReason;
  }) {
    super(`Could not resolve ${filePath}: ${cause.message}`, { cause });
    this.name = "PathResolutionError";
    this.filePath = filePath;
    this.reason = reason;
  }
}

function missing({ error }: { readonly error: unknown }): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function resolveCanonical({
  filePath,
  depth,
}: {
  readonly filePath: string;
  readonly depth: number;
}): string {
  if (depth > maximumLinkDepth)
    throw new PathResolutionError({
      filePath,
      cause: new Error("Too many symbolic links"),
      reason: "loop",
    });
  const absolute = path.resolve(filePath);
  const parent = path.dirname(absolute);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(absolute);
  } catch (error) {
    if (!missing({ error })) throw error;
  }
  if (stat === undefined) {
    if (parent === absolute) return absolute;
    return path.join(
      resolveCanonical({ filePath: parent, depth }),
      path.basename(absolute),
    );
  }
  if (!stat.isSymbolicLink()) return fs.realpathSync(absolute);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    if (!missing({ error })) throw error;
  }
  // A dangling link: follow its target as far as it exists. The kernel
  // resolves a relative target from the link's real directory and applies
  // its `..` segments physically, as for any requested path.
  const target = joinUnnormalized({
    base: resolveCanonical({ filePath: parent, depth }),
    value: fs.readlinkSync(absolute),
  });
  return resolveCanonical({
    filePath: physicalPath({ filePath: target, depth: depth + 1 }),
    depth: depth + 1,
  });
}

/**
 * `value` resolved against `base` without normalizing it: `..` and `.`
 * segments are kept, so `physicalPath` can apply them as the kernel does.
 */
export function joinUnnormalized({
  base,
  value,
}: {
  readonly base: string;
  readonly value: string;
}): string {
  if (path.isAbsolute(value)) return value;
  return base.endsWith(path.sep)
    ? `${base}${value}`
    : `${base}${path.sep}${value}`;
}

/**
 * Guard's own paths and their canonical forms, without repeats: the roots
 * the D23 floor protects. The floor's rules, its drop filter and the kernel
 * denies all name them through this, so none can disagree about the roots.
 */
export function guardRoots({
  guardPaths,
}: {
  readonly guardPaths: readonly string[];
}): string[] {
  return [
    ...new Set(
      guardPaths.flatMap((guardPath) => [
        guardPath,
        canonicalPath({ filePath: guardPath }),
      ]),
    ),
  ];
}

/**
 * `filePath` folded the way a default macOS volume compares names: case
 * and Unicode normalization do not distinguish files there. APFS folds case
 * fully, so `auth.jſon` opens `auth.json` and `ﬁ` names `fi`: lowercasing
 * alone keeps those apart, and uppercasing first expands them (the leading
 * lowercase is for `ẞ`, which is already uppercase). It may also equate
 * names APFS keeps apart (`ı` and `i`), which only makes a floor deny more.
 * Elsewhere the path is unchanged. Only the Guard-path and credential floors
 * compare through this.
 */
export function floorComparablePath({
  filePath,
}: {
  readonly filePath: string;
}): string {
  if (process.platform !== "darwin") return filePath;
  return filePath
    .normalize("NFC")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase()
    .normalize("NFC");
}

/** Whether `candidate` is `root` or lies beneath it, compared folded. */
export function isEqualOrUnder({
  candidate,
  root,
}: {
  readonly candidate: string;
  readonly root: string;
}): boolean {
  const folded = floorComparablePath({ filePath: candidate });
  const foldedRoot = floorComparablePath({ filePath: root });
  return folded === foldedRoot || folded.startsWith(`${foldedRoot}${path.sep}`);
}

/**
 * Whether `root` lies strictly beneath `ancestor`, compared folded. The
 * floor's drop filter must never use this: an ancestor of a Guard root is
 * not itself protected.
 */
export function isAncestorOf({
  ancestor,
  root,
}: {
  readonly ancestor: string;
  readonly root: string;
}): boolean {
  const folded = floorComparablePath({ filePath: root });
  const foldedAncestor = floorComparablePath({ filePath: ancestor });
  const prefix = foldedAncestor.endsWith(path.sep)
    ? foldedAncestor
    : `${foldedAncestor}${path.sep}`;
  return folded !== foldedAncestor && folded.startsWith(prefix);
}

/** `~name/…`, which names another account's home directory. */
const otherHomePrefix = /^~[^/]/;

/** Whether `value` begins with another account's `~name`. */
export function namesOtherHome({ value }: { readonly value: string }): boolean {
  return otherHomePrefix.test(value);
}

/** A JSON Schema `pattern` accepting only values that do not name `~name`. */
export const ownHomeOnlyPattern = `^(?!${otherHomePrefix.source.replace(/^\^/, "")})`;

/**
 * A home directory `~` cannot expand under: not absolute (an empty or
 * relative `$HOME`), so `~/x` would name `/x` or a path under the working
 * directory instead of the account's own files.
 */
export class HomeDirectoryError extends Error {
  readonly home: string;

  constructor({ home }: { readonly home: string }) {
    super(
      `Cannot expand ~: home directory ${JSON.stringify(home)} is not an absolute path`,
    );
    this.name = "HomeDirectoryError";
    this.home = home;
  }
}

/** Whether `value` is `~` or starts with `~/`: the forms `expandHome` expands. */
export function isHomeRelative({ value }: { readonly value: string }): boolean {
  return value === "~" || value.startsWith("~/");
}

/**
 * `~` and `~/…` expanded as the shell does, under `home`, without
 * normalizing the rest. Callers pass the session's home
 * (`RuntimeInputs.home`), never the process's. Another user's `~name` is
 * not expanded; callers treat it as unresolvable or reject it. Shell
 * operands, path rules, sandbox patterns, directory globs and prompt files
 * all expand `~` through this, so a home that is not absolute fails every
 * one of them loudly (`HomeDirectoryError`).
 */
export function expandHome({
  value,
  home,
}: {
  readonly value: string;
  readonly home: string;
}): string {
  if (!isHomeRelative({ value })) return value;
  if (!path.isAbsolute(home)) throw new HomeDirectoryError({ home });
  if (value === "~") return home;
  return joinUnnormalized({ base: home, value: value.replace(/^~\/+/, "") });
}

/**
 * `filePath` with each `..` applied the way the kernel does: to the real
 * path of everything before it, so `link/..` is the parent of the link's
 * target. Lexical normalization (`path.resolve`) would instead drop the
 * link and its `..` together.
 */
function physicalPath({
  filePath,
  depth,
}: {
  readonly filePath: string;
  readonly depth: number;
}): string {
  const segments = filePath.split(path.sep);
  const upAt = segments.indexOf("..");
  if (upAt === -1) return path.resolve(filePath);
  // Every character is literal here, as the kernel reads it: a shell
  // wildcard in an operand is checked where the operand is parsed.
  const head = segments.slice(0, upAt).join(path.sep) || path.sep;
  const parent = path.dirname(resolveCanonical({ filePath: head, depth }));
  return physicalPath({
    filePath: [parent, ...segments.slice(upAt + 1)].join(path.sep),
    depth,
  });
}

/**
 * The path a filesystem operation on `filePath` reaches. Every existing
 * ancestor and link (including a dangling one, which a write would create
 * through) is resolved, and missing trailing segments are kept as written.
 * A `..` applies to the real path before it, as the kernel applies it.
 * Any other filesystem failure (a link loop, an unreadable directory)
 * throws a PathResolutionError, so an unresolvable path fails closed rather
 * than being treated as its logical spelling. Other errors are bugs and
 * propagate unchanged.
 */
export function canonicalPath({
  filePath,
}: {
  readonly filePath: string;
}): string {
  if (!path.isAbsolute(filePath))
    throw new Error(`canonicalPath needs an absolute path: ${filePath}`);
  try {
    return resolveCanonical({
      filePath: physicalPath({ filePath, depth: 0 }),
      depth: 0,
    });
  } catch (cause) {
    if (cause instanceof PathResolutionError || !isErrnoError(cause))
      throw cause;
    throw new PathResolutionError({
      filePath,
      cause,
      reason: reasonForCode({ code: cause.code }),
    });
  }
}
