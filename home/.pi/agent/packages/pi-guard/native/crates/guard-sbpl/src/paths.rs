//! The POSIX path operations sandbox-runtime 0.0.71 performs with Node's
//! `path` and `fs` modules, reproduced exactly so the compiled profile names
//! the same paths. Every input here is absolute.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io;

/// Resolves symlinks the way Node's `fs.realpathSync` (the JavaScript
/// implementation sandbox-runtime calls, not `realpathSync.native`) does.
/// The compiler takes it as an input so it performs no filesystem access of
/// its own; [`NodeRealpath`] is the real implementation.
pub trait PathResolver {
    fn realpath(&self, path: &str) -> io::Result<String>;
}

/// Node's `fs.realpathSync`: walk the path one component at a time, `lstat`
/// each, and splice in each symlink's target. Unlike `realpath(3)` on macOS it
/// keeps the spelling (including case) of components that are not symlinks.
#[derive(Debug, Clone, Copy, Default)]
pub struct NodeRealpath;

/// Symlink expansions before giving up, like the kernel's `MAXSYMLINKS`. Node
/// itself has no bound; a cycle there never terminates, so any bound here only
/// turns a hang into the same "keep the original path" outcome as an error.
const MAX_SYMLINK_EXPANSIONS: usize = 40;

impl PathResolver for NodeRealpath {
    fn realpath(&self, path: &str) -> io::Result<String> {
        let mut pending: Vec<String> = segments(&resolve_absolute(path))
            .rev()
            .map(str::to_owned)
            .collect();
        let mut current = String::from("/");
        let mut expansions = 0;
        while let Some(segment) = pending.pop() {
            let candidate = join(&current, &segment);
            let metadata = std::fs::symlink_metadata(&candidate)?;
            if !metadata.file_type().is_symlink() {
                current = candidate;
                continue;
            }
            expansions += 1;
            if expansions > MAX_SYMLINK_EXPANSIONS {
                return Err(io::Error::other(format!(
                    "too many symlinks resolving {path:?}"
                )));
            }
            let target = std::fs::read_link(&candidate)?;
            let target = target.to_str().ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("symlink target of {candidate:?} is not UTF-8"),
                )
            })?;
            // Node: `p = resolve(resolve(previous, target), rest)`, then restart
            // from the root.
            let spliced = resolve_against(&current, target);
            let rest: Vec<String> = pending.drain(..).rev().collect();
            let restarted = resolve_absolute(&format!("{spliced}/{}", rest.join("/")));
            pending = segments(&restarted).rev().map(str::to_owned).collect();
            current = String::from("/");
        }
        Ok(current)
    }
}

/// One compile's realpath cache. sandbox-runtime resolves the same paths
/// many times per profile (each deny root for its rule, again for its
/// move-blocking rules and the nested-deny check), and Node's
/// `realpathSync` walks every component with `lstat` each time. The
/// filesystem is taken as fixed for the length of one compile, as it is
/// for one sandbox-runtime wrap; a new compile starts a new cache.
pub(crate) struct CachedRealpath<'a> {
    resolver: &'a dyn PathResolver,
    answers: RefCell<HashMap<String, CachedAnswer>>,
}

/// A resolved path, or the failure's kind and message (`io::Error` cannot
/// be cloned).
type CachedAnswer = Result<String, (io::ErrorKind, String)>;

impl<'a> CachedRealpath<'a> {
    pub(crate) fn new(resolver: &'a dyn PathResolver) -> CachedRealpath<'a> {
        CachedRealpath {
            resolver,
            answers: RefCell::new(HashMap::new()),
        }
    }
}

impl PathResolver for CachedRealpath<'_> {
    fn realpath(&self, path: &str) -> io::Result<String> {
        let cached = self.answers.borrow().get(path).cloned();
        let answer = match cached {
            Some(answer) => answer,
            None => {
                let answer = self
                    .resolver
                    .realpath(path)
                    .map_err(|error| (error.kind(), error.to_string()));
                self.answers
                    .borrow_mut()
                    .insert(path.to_owned(), answer.clone());
                answer
            }
        };
        answer.map_err(|(kind, message)| io::Error::new(kind, message))
    }
}

fn segments(path: &str) -> impl DoubleEndedIterator<Item = &str> {
    path.split('/').filter(|segment| !segment.is_empty())
}

fn join(directory: &str, segment: &str) -> String {
    if directory == "/" {
        format!("/{segment}")
    } else {
        format!("{directory}/{segment}")
    }
}

/// `path.resolve(p)` for an absolute `p`: collapse `.`, `..` and repeated
/// separators, and drop any trailing separator.
pub(crate) fn resolve_absolute(path: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    for segment in segments(path) {
        match segment {
            "." => {}
            ".." => {
                kept.pop();
            }
            other => kept.push(other),
        }
    }
    format!("/{}", kept.join("/"))
}

/// `path.resolve(base, target)` for an absolute `base`.
pub(crate) fn resolve_against(base: &str, target: &str) -> String {
    if target.starts_with('/') {
        resolve_absolute(target)
    } else {
        resolve_absolute(&format!("{base}/{target}"))
    }
}

/// `path.normalize(p)` for an absolute `p`: like `resolve_absolute`, but a
/// trailing separator survives.
pub(crate) fn normalize(path: &str) -> String {
    let resolved = resolve_absolute(path);
    if path.ends_with('/') && resolved != "/" {
        format!("{resolved}/")
    } else {
        resolved
    }
}

/// `path.dirname(p)` for an absolute `p`.
pub(crate) fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        None | Some(0) => String::from("/"),
        Some(index) => trimmed[..index].to_owned(),
    }
}

/// sandbox-runtime's `containsGlobChars` (POSIX).
pub(crate) fn contains_glob_chars(pattern: &str) -> bool {
    pattern.contains(['*', '?', '[', ']'])
}

/// The text before the first glob character: `pattern.split(/[*?[\]]/)[0]`.
pub(crate) fn static_prefix(pattern: &str) -> &str {
    match pattern.find(['*', '?', '[', ']']) {
        Some(index) => &pattern[..index],
        None => pattern,
    }
}

/// The directory a glob's static prefix names: the prefix without its
/// trailing `/`, or the prefix's parent when it ends mid-segment.
pub(crate) fn glob_base_directory(prefix: &str) -> String {
    match prefix.strip_suffix('/') {
        Some(directory) => directory.to_owned(),
        None => dirname(prefix),
    }
}

/// sandbox-runtime's `removeTrailingGlobSuffix`: `/x/**` means `/x` and
/// everything beneath it, which a Seatbelt `subpath` already expresses.
pub(crate) fn remove_trailing_glob_suffix(pattern: &str) -> String {
    let stripped = pattern.strip_suffix("/**").unwrap_or(pattern);
    if stripped.is_empty() {
        String::from("/")
    } else {
        stripped.to_owned()
    }
}

/// sandbox-runtime's `isSymlinkOutsideBoundary`: whether a resolved path
/// would broaden the scope of the original (resolve to an ancestor, a
/// top-level directory, or somewhere unrelated), in which case the original
/// spelling is kept. Ported branch for branch.
pub(crate) fn is_symlink_outside_boundary(original: &str, resolved: &str) -> bool {
    let normalized_original = normalize(original);
    let normalized_resolved = normalize(resolved);
    if normalized_resolved == normalized_original {
        return false;
    }
    let private_original = format!("/private{normalized_original}");
    if normalized_original.starts_with("/tmp/") && normalized_resolved == private_original {
        return false;
    }
    if normalized_original.starts_with("/var/") && normalized_resolved == private_original {
        return false;
    }
    if normalized_original.starts_with("/private/tmp/")
        && normalized_resolved == normalized_original
    {
        return false;
    }
    if normalized_original.starts_with("/private/var/")
        && normalized_resolved == normalized_original
    {
        return false;
    }
    if normalized_resolved == "/" {
        return true;
    }
    if normalized_resolved
        .split('/')
        .filter(|part| !part.is_empty())
        .count()
        <= 1
    {
        return true;
    }
    let resolved_with_separator = format!("{normalized_resolved}/");
    if normalized_original.starts_with(&resolved_with_separator) {
        return true;
    }
    let canonical_original =
        if normalized_original.starts_with("/tmp/") || normalized_original.starts_with("/var/") {
            private_original
        } else {
            normalized_original.clone()
        };
    let has_canonical_form = canonical_original != normalized_original;
    if has_canonical_form && canonical_original.starts_with(&resolved_with_separator) {
        return true;
    }
    let resolved_starts_with_original =
        normalized_resolved.starts_with(&format!("{normalized_original}/"));
    let resolved_starts_with_canonical =
        has_canonical_form && normalized_resolved.starts_with(&format!("{canonical_original}/"));
    let resolved_is_canonical = has_canonical_form && normalized_resolved == canonical_original;
    let resolved_is_same = normalized_resolved == normalized_original;
    !resolved_is_same
        && !resolved_is_canonical
        && !resolved_starts_with_original
        && !resolved_starts_with_canonical
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirname_matches_node_for_absolute_paths() {
        assert_eq!(dirname("/a/b"), "/a");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("/a/b/"), "/a");
        assert_eq!(dirname("/"), "/");
    }

    #[test]
    fn resolve_and_normalize_match_node() {
        assert_eq!(resolve_absolute("/a//b/./c/../d/"), "/a/b/d");
        assert_eq!(normalize("/a//b/"), "/a/b/");
        assert_eq!(resolve_against("/x/y", "../z"), "/x/z");
        assert_eq!(resolve_against("/x/y", "/abs"), "/abs");
        assert_eq!(resolve_against("/", "**/.git"), "/**/.git");
    }

    #[test]
    fn trailing_glob_suffix_strips_once() {
        assert_eq!(remove_trailing_glob_suffix("/a/**"), "/a");
        assert_eq!(remove_trailing_glob_suffix("/**"), "/");
        assert_eq!(remove_trailing_glob_suffix("/a/**/*"), "/a/**/*");
        assert_eq!(remove_trailing_glob_suffix("/a/**/**"), "/a/**");
    }

    #[test]
    fn symlink_boundary_allows_private_aliases_and_rejects_ancestors() {
        assert!(!is_symlink_outside_boundary("/tmp/x", "/private/tmp/x"));
        assert!(!is_symlink_outside_boundary(
            "/var/folders/a",
            "/private/var/folders/a"
        ));
        assert!(is_symlink_outside_boundary("/tmp/claude", "/tmp"));
        assert!(is_symlink_outside_boundary("/a/b/c", "/a/b"));
        assert!(is_symlink_outside_boundary("/a/link", "/elsewhere/target"));
        assert!(!is_symlink_outside_boundary("/a/link", "/a/link/deeper"));
        assert!(is_symlink_outside_boundary("/dev/stdout", "/dev/ttys003"));
    }
}
