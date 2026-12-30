//! `ExecSpec` -> SBPL, reproducing sandbox-runtime 0.0.71's macOS profile
//! (`macos-sandbox-utils.js` `generateSandboxProfile`, fed by
//! `sandbox-manager.js` `wrapWithSandbox`) for the `SandboxRuntimeConfig`
//! pi-guard's `toRuntimeConfig` builds today.
//!
//! Fixed by that config, so not inputs here: no Unix-socket allowances, no
//! pseudo-terminal rules (`allowPty` unset), `.git/config` write-denied
//! (`allowGitConfig` unset), no credential masking, no TLS-terminating CA.
//!
//! One deliberate difference: in network `deny` mode sandbox-runtime routes
//! the child through its own HTTP/SOCKS proxy, which refuses every host
//! (`deniedDomains: ["*"]`, `strictAllowlist`), and opens loopback to that
//! proxy's ephemeral port. `guard-exec` runs no proxy, so those three
//! `localhost:<port>` lines are not emitted; the kernel denies the egress the
//! proxy would have refused.

use crate::glob::glob_to_regex;
use crate::paths::{
    CachedRealpath, PathResolver, contains_glob_chars, dirname, glob_base_directory,
    is_symlink_outside_boundary, remove_trailing_glob_suffix, resolve_against, static_prefix,
};
use crate::spec::{ExecSpec, NetworkMode, SpecError};
use std::fmt;

pub struct CompileInput<'a> {
    pub spec: &'a ExecSpec,
    /// Sandbox-runtime's `process.cwd()`, which `guard-exec` must supply
    /// explicitly.
    ///
    /// Inside Pi this is the session root: the spec's `sessionRoot` as
    /// `getcwd(3)` reports it from there (symlinks resolved).
    ///
    /// It is the base of the mandatory denies for `.gitconfig`, `.git/hooks`
    /// and the rest, whatever the command's cwd.
    pub resolved_session_root: &'a str,
    pub resolver: &'a dyn PathResolver,
}

/// A compiled Seatbelt profile, ready for `sandbox-exec -p`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sbpl(String);

impl Sbpl {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Sbpl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompileError {
    InvalidSpec(SpecError),
    /// A host fact is not an absolute path.
    InvalidHost {
        field: &'static str,
        path: String,
    },
}

impl CompileError {
    pub fn code(&self) -> &'static str {
        match self {
            CompileError::InvalidSpec(error) => error.code(),
            CompileError::InvalidHost { .. } => "host_relative_path",
        }
    }
}

impl fmt::Display for CompileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CompileError::InvalidSpec(error) => error.fmt(f),
            CompileError::InvalidHost { field, path } => {
                write!(f, "host {field} must be an absolute path: {path:?}")
            }
        }
    }
}

impl std::error::Error for CompileError {}

impl From<SpecError> for CompileError {
    fn from(error: SpecError) -> Self {
        CompileError::InvalidSpec(error)
    }
}

/// sandbox-runtime's `DANGEROUS_FILES`.
const DANGEROUS_FILES: [&str; 9] = [
    ".gitconfig",
    ".gitmodules",
    ".bashrc",
    ".bash_profile",
    ".zshrc",
    ".zprofile",
    ".profile",
    ".ripgreprc",
    ".mcp.json",
];

/// sandbox-runtime's `getDangerousDirectories()` (`.git` is handled by the
/// hooks and config entries instead).
const DANGEROUS_DIRECTORIES: [&str; 4] = [".vscode", ".idea", ".claude/commands", ".claude/agents"];

/// `getDefaultWritePaths()` entries that do not depend on the home directory.
const DEFAULT_WRITE_PATHS: [&str; 8] = [
    "/dev/stdout",
    "/dev/stderr",
    "/dev/null",
    "/dev/tty",
    "/dev/dtracehelper",
    "/dev/autofs_nowait",
    "/tmp/claude",
    "/private/tmp/claude",
];

/// `getDefaultWritePaths()` entries joined onto the home directory.
const DEFAULT_HOME_WRITE_PATHS: [&str; 2] = [".npm/_logs", ".claude/debug"];

const PROFILE_PREAMBLE: &[&str] = &[
    "; Essential permissions - based on Chrome sandbox policy",
    "; Process permissions",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow mach-priv-task-port (target same-sandbox))",
    "",
    "; User preferences",
    "(allow user-preference-read)",
    "",
    "; Mach IPC - specific services only (no wildcard)",
    "(allow mach-lookup",
    "  (global-name \"com.apple.audio.systemsoundserver\")",
    "  (global-name \"com.apple.distributed_notifications@Uv3\")",
    "  (global-name \"com.apple.FontObjectsServer\")",
    "  (global-name \"com.apple.fonts\")",
    "  (global-name \"com.apple.logd\")",
    "  (global-name \"com.apple.lsd.mapdb\")",
    "  (global-name \"com.apple.PowerManagement.control\")",
    "  (global-name \"com.apple.system.logger\")",
    "  (global-name \"com.apple.system.notification_center\")",
    "  (global-name \"com.apple.system.opendirectoryd.libinfo\")",
    "  (global-name \"com.apple.system.opendirectoryd.membership\")",
    "  (global-name \"com.apple.bsd.dirhelper\")",
    "  (global-name \"com.apple.securityd.xpc\")",
    "  (global-name \"com.apple.coreservices.launchservicesd\")",
    ")",
    "",
];

const WEAKER_NETWORK_ISOLATION: &[&str] = &[
    "; trustd.agent - needed for Go TLS certificate verification (weaker network isolation)",
    "(allow mach-lookup (global-name \"com.apple.trustd.agent\"))",
];

const APPLE_EVENTS: &[&str] = &[
    "; Apple Events - opt-in; needed for open/osascript to talk to other apps (appleeventsd)",
    "(allow appleevent-send)",
    "(allow mach-lookup (global-name \"com.apple.coreservices.appleevents\"))",
    "; Launch Services open requests need the lsopen operation plus, on",
    "; macOS 14/15, coreservicesd and the quarantine resolver - without",
    "; these open fails with -10822 kLSServerCommunicationErr or -54",
    "(allow lsopen)",
    "(allow mach-lookup (global-name \"com.apple.CoreServices.coreservicesd\"))",
    "(allow mach-lookup (global-name \"com.apple.coreservices.quarantine-resolver\"))",
];

const PROFILE_SYSTEM: &[&str] = &[
    "",
    "; POSIX IPC - shared memory",
    "(allow ipc-posix-shm)",
    "",
    "; POSIX IPC - semaphores for Python multiprocessing",
    "(allow ipc-posix-sem)",
    "",
    "; IOKit - specific operations only",
    "(allow iokit-open",
    "  (iokit-registry-entry-class \"IOSurfaceRootUserClient\")",
    "  (iokit-registry-entry-class \"RootDomainUserClient\")",
    "  (iokit-user-client-class \"IOSurfaceSendRight\")",
    ")",
    "",
    "; IOKit properties",
    "(allow iokit-get-properties)",
    "",
    "; Specific safe system-sockets, doesn't allow network access",
    "(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
    "",
    "; sysctl - specific sysctls only",
    "(allow sysctl-read",
    "  (sysctl-name \"hw.activecpu\")",
    "  (sysctl-name \"hw.busfrequency_compat\")",
    "  (sysctl-name \"hw.byteorder\")",
    "  (sysctl-name \"hw.cacheconfig\")",
    "  (sysctl-name \"hw.cachelinesize_compat\")",
    "  (sysctl-name \"hw.cpufamily\")",
    "  (sysctl-name \"hw.cpufrequency\")",
    "  (sysctl-name \"hw.cpufrequency_compat\")",
    "  (sysctl-name \"hw.cputype\")",
    "  (sysctl-name \"hw.l1dcachesize_compat\")",
    "  (sysctl-name \"hw.l1icachesize_compat\")",
    "  (sysctl-name \"hw.l2cachesize_compat\")",
    "  (sysctl-name \"hw.l3cachesize_compat\")",
    "  (sysctl-name \"hw.logicalcpu\")",
    "  (sysctl-name \"hw.logicalcpu_max\")",
    "  (sysctl-name \"hw.machine\")",
    "  (sysctl-name \"hw.memsize\")",
    "  (sysctl-name \"hw.ncpu\")",
    "  (sysctl-name \"hw.nperflevels\")",
    "  (sysctl-name \"hw.packages\")",
    "  (sysctl-name \"hw.pagesize_compat\")",
    "  (sysctl-name \"hw.pagesize\")",
    "  (sysctl-name \"hw.physicalcpu\")",
    "  (sysctl-name \"hw.physicalcpu_max\")",
    "  (sysctl-name \"hw.tbfrequency_compat\")",
    "  (sysctl-name \"hw.vectorunit\")",
    "  (sysctl-name \"kern.argmax\")",
    "  (sysctl-name \"kern.bootargs\")",
    "  (sysctl-name \"kern.hostname\")",
    "  (sysctl-name \"kern.maxfiles\")",
    "  (sysctl-name \"kern.maxfilesperproc\")",
    "  (sysctl-name \"kern.maxproc\")",
    "  (sysctl-name \"kern.ngroups\")",
    "  (sysctl-name \"kern.osproductversion\")",
    "  (sysctl-name \"kern.osrelease\")",
    "  (sysctl-name \"kern.ostype\")",
    "  (sysctl-name \"kern.osvariant_status\")",
    "  (sysctl-name \"kern.osversion\")",
    "  (sysctl-name \"kern.secure_kernel\")",
    "  (sysctl-name \"kern.tcsm_available\")",
    "  (sysctl-name \"kern.tcsm_enable\")",
    "  (sysctl-name \"kern.usrstack64\")",
    "  (sysctl-name \"kern.version\")",
    "  (sysctl-name \"kern.willshutdown\")",
    "  (sysctl-name \"machdep.cpu.brand_string\")",
    "  (sysctl-name \"machdep.ptrauth_enabled\")",
    "  (sysctl-name \"security.mac.lockdown_mode_state\")",
    "  (sysctl-name \"sysctl.proc_cputype\")",
    "  (sysctl-name \"vm.loadavg\")",
    "  (sysctl-name-prefix \"hw.optional.arm\")",
    "  (sysctl-name-prefix \"hw.optional.arm.\")",
    "  (sysctl-name-prefix \"hw.optional.armv8_\")",
    "  (sysctl-name-prefix \"hw.perflevel\")",
    "  (sysctl-name-prefix \"kern.proc.all\")",
    "  (sysctl-name-prefix \"kern.proc.pgrp.\")",
    "  (sysctl-name-prefix \"kern.proc.pid.\")",
    "  (sysctl-name-prefix \"machdep.cpu.\")",
    "  (sysctl-name-prefix \"net.routetable.\")",
    ")",
    "",
    "; V8 thread calculations",
    "(allow sysctl-write",
    "  (sysctl-name \"kern.tcsm_enable\")",
    ")",
    "",
    "; Distributed notifications",
    "(allow distributed-notification-post)",
    "",
    "; Specific mach-lookup permissions for security operations",
    "(allow mach-lookup (global-name \"com.apple.SecurityServer\"))",
    "",
    "; File I/O on device files",
    "(allow file-ioctl (literal \"/dev/null\"))",
    "(allow file-ioctl (literal \"/dev/zero\"))",
    "(allow file-ioctl (literal \"/dev/random\"))",
    "(allow file-ioctl (literal \"/dev/urandom\"))",
    "(allow file-ioctl (literal \"/dev/dtracehelper\"))",
    "(allow file-ioctl (literal \"/dev/tty\"))",
    "",
    "(allow file-ioctl file-read-data file-write-data",
    "  (require-all",
    "    (literal \"/dev/null\")",
    "    (vnode-type CHARACTER-DEVICE)",
    "  )",
    ")",
    "",
];

/// Network `deny` with `allowLocalBinding`: local listeners, and outbound
/// only to loopback (see sandbox-runtime's comment on `(local ip "*:*")`).
const LOCAL_BINDING: &[&str] = &[
    "(allow network-bind (local ip \"*:*\"))",
    "(allow network-inbound (local ip \"*:*\"))",
    "(allow network-outbound (remote ip \"localhost:*\"))",
];

/// Compile a validated spec to the profile sandbox-runtime would generate.
pub fn compile(input: &CompileInput<'_>) -> Result<Sbpl, CompileError> {
    let CompileInput {
        spec,
        resolved_session_root: session_root,
        resolver,
    } = *input;
    spec.validate()?;
    // Absolute is all sandbox-runtime relies on: it resolves onto the
    // session root. (The spec's `home` was validated above.)
    if !session_root.starts_with('/') || session_root.contains('\0') {
        return Err(CompileError::InvalidHost {
            field: "session root",
            path: session_root.to_owned(),
        });
    }
    let resolver = CachedRealpath::new(resolver);
    let compiler = Compiler {
        session_root,
        log_tag: &spec.log_tag,
        resolver: &resolver,
    };
    Ok(Sbpl(compiler.profile(spec).join("\n")))
}

/// Filters in first-insertion order, deduplicated, like the JavaScript `Set`
/// sandbox-runtime collects them in.
#[derive(Default)]
struct OrderedSet(Vec<String>);

impl OrderedSet {
    fn insert(&mut self, value: String) {
        if !self.0.contains(&value) {
            self.0.push(value);
        }
    }
}

struct Compiler<'a> {
    session_root: &'a str,
    /// The run's tag, in every `(with message ...)` and the `; LogTag:`
    /// comment, so a kernel denial in the log names the run it came from.
    log_tag: &'a str,
    resolver: &'a dyn PathResolver,
}

impl Compiler<'_> {
    fn profile(&self, spec: &ExecSpec) -> Vec<String> {
        let filesystem = &spec.filesystem;
        let strip = |roots: &[String]| -> Vec<String> {
            roots
                .iter()
                .map(|root| remove_trailing_glob_suffix(root))
                .collect()
        };
        let write_allow: Vec<String> = self
            .default_write_paths(&spec.home)
            .into_iter()
            .chain(strip(&filesystem.write_allow_roots))
            .collect();
        let write_deny = strip(&filesystem.write_deny_roots);
        let read_deny = strip(&filesystem.read_deny_roots);
        let read_allow = strip(&filesystem.read_allow_roots);
        let network_allowed = spec.network.mode == NetworkMode::Allow;

        let mut lines: Vec<String> = vec![
            "(version 1)".into(),
            format!("(deny default (with message \"{}\"))", self.log_tag),
            String::new(),
            format!("; LogTag: {}", self.log_tag),
            String::new(),
        ];
        lines.extend(PROFILE_PREAMBLE.iter().map(|line| line.to_string()));
        // enableWeakerNetworkIsolation is derived: true exactly when the
        // network is allowed (D32).
        if network_allowed {
            lines.extend(WEAKER_NETWORK_ISOLATION.iter().map(|line| line.to_string()));
        }
        if spec.allow_apple_events {
            lines.extend(APPLE_EVENTS.iter().map(|line| line.to_string()));
        }
        if !spec.allow_mach_lookup.is_empty() {
            lines.push("; User-specified XPC/Mach services".into());
            for service in &spec.allow_mach_lookup {
                lines.push(format!(
                    "(allow mach-lookup (global-name {}))",
                    quote(service)
                ));
            }
        }
        lines.extend(PROFILE_SYSTEM.iter().map(|line| line.to_string()));

        lines.push("; Network".into());
        if network_allowed {
            lines.push("(allow network*)".into());
        } else if spec.network.denies_with_local_binding() {
            lines.extend(LOCAL_BINDING.iter().map(|line| line.to_string()));
        }
        lines.push(String::new());

        lines.push("; File read".into());
        lines.extend(self.read_rules(&read_deny, &read_allow, &write_allow));
        lines.push(String::new());

        lines.push("; File write".into());
        lines.extend(self.write_rules(&write_allow, &write_deny));
        lines
    }

    fn default_write_paths(&self, home: &str) -> Vec<String> {
        DEFAULT_WRITE_PATHS
            .iter()
            .map(|path| path.to_string())
            .chain(
                DEFAULT_HOME_WRITE_PATHS
                    .iter()
                    .map(|relative| resolve_against(home, relative)),
            )
            .collect()
    }

    /// `macGetMandatoryDenyPatterns(false)`, anchored at the session root
    /// rather than the command's cwd (D32): sandbox-runtime anchors them at
    /// Pi's process cwd, which is the session root.
    fn mandatory_deny_patterns(&self) -> Vec<String> {
        let cwd = self.session_root;
        let mut patterns = OrderedSet::default();
        for file in DANGEROUS_FILES {
            patterns.insert(resolve_against(cwd, file));
            patterns.insert(format!("**/{file}"));
        }
        for directory in DANGEROUS_DIRECTORIES {
            patterns.insert(resolve_against(cwd, directory));
            patterns.insert(format!("**/{directory}/**"));
        }
        patterns.insert(resolve_against(cwd, ".git/hooks"));
        patterns.insert("**/.git/hooks/**".into());
        patterns.insert(resolve_against(cwd, ".git/config"));
        patterns.insert("**/.git/config".into());
        patterns.0
    }

    /// sandbox-runtime's `normalizePathForSandbox` on macOS. Its `~`
    /// expansion is unreachable: every path here is absolute or one of the
    /// relative mandatory patterns.
    fn normalize_for_sandbox(&self, pattern: &str) -> String {
        let mut pattern = pattern.to_owned();
        if pattern.ends_with('/') && pattern != "/" && !contains_glob_chars(&pattern) {
            let trimmed = pattern.trim_end_matches('/');
            pattern = if trimmed.is_empty() {
                "/".into()
            } else {
                trimmed.into()
            };
        }
        let normalized = if pattern.starts_with('/') {
            pattern
        } else {
            resolve_against(self.session_root, &pattern)
        };
        if contains_glob_chars(&normalized) {
            let prefix = static_prefix(&normalized);
            if prefix.is_empty() || prefix == "/" {
                return normalized;
            }
            let base = glob_base_directory(prefix);
            // A missing base keeps the pattern as written, as in sandbox-runtime.
            if let Ok(resolved) = self.resolver.realpath(&base)
                && !is_symlink_outside_boundary(&base, &resolved)
            {
                return format!("{resolved}{}", &normalized[base.len()..]);
            }
            return normalized;
        }
        // A missing path keeps its spelling, as in sandbox-runtime: Seatbelt
        // then matches it once it exists under exactly that name.
        match self.resolver.realpath(&normalized) {
            Ok(resolved) if !is_symlink_outside_boundary(&normalized, &resolved) => resolved,
            _ => normalized,
        }
    }

    fn path_filter(&self, normalized: &str) -> String {
        if contains_glob_chars(normalized) {
            format!("(regex {})", quote(&glob_to_regex(normalized)))
        } else {
            format!("(subpath {})", quote(normalized))
        }
    }

    /// `generateMoveBlockingRules`: deny unlinking or creating the protected
    /// paths and every ancestor, so a protected path cannot be moved away or
    /// replaced by a planted symlink.
    fn move_blocking_rules(&self, patterns: &[String]) -> Vec<String> {
        let mut filters = OrderedSet::default();
        for pattern in patterns {
            let normalized = self.normalize_for_sandbox(pattern);
            filters.insert(self.path_filter(&normalized));
            let base = if contains_glob_chars(&normalized) {
                let prefix = static_prefix(&normalized);
                if prefix.is_empty() || prefix == "/" {
                    continue;
                }
                let base = glob_base_directory(prefix);
                filters.insert(format!("(literal {})", quote(&base)));
                base
            } else {
                normalized
            };
            for ancestor in ancestor_directories(&base) {
                filters.insert(format!("(literal {})", quote(&ancestor)));
            }
        }
        self.render_rule(
            "deny",
            &["file-write-unlink", "file-write-create"],
            &filters,
        )
    }

    /// `generateReadRules`: allow all reads, deny the read-deny roots,
    /// re-allow the read-allow roots, and re-deny literal denies nested in a
    /// literal allow.
    fn read_rules(
        &self,
        deny_only: &[String],
        allow_within_deny: &[String],
        write_allow: &[String],
    ) -> Vec<String> {
        let mut rules = vec![String::from("(allow file-read*)")];
        let mut denies_root = false;
        let mut deny_filters = OrderedSet::default();
        for pattern in deny_only {
            let normalized = self.normalize_for_sandbox(pattern);
            if normalized == "/" {
                denies_root = true;
            }
            deny_filters.insert(self.path_filter(&normalized));
        }
        rules.extend(self.render_rule("deny", &["file-read*"], &deny_filters));
        if denies_root {
            rules.push("(allow file-read* (literal \"/\"))".into());
        }
        let mut allowed_subpaths = Vec::new();
        let mut allow_filters = OrderedSet::default();
        for pattern in allow_within_deny {
            let normalized = self.normalize_for_sandbox(pattern);
            if !contains_glob_chars(&normalized) {
                allowed_subpaths.push(normalized.clone());
            }
            allow_filters.insert(self.path_filter(&normalized));
        }
        rules.extend(self.render_rule("allow", &["file-read*"], &allow_filters));
        let mut nested_deny_filters = OrderedSet::default();
        for pattern in deny_only {
            if contains_glob_chars(pattern) {
                continue;
            }
            let normalized = self.normalize_for_sandbox(pattern);
            let nested = allowed_subpaths
                .iter()
                .any(|allowed| normalized.starts_with(&format!("{allowed}/")));
            if nested {
                nested_deny_filters.insert(self.path_filter(&normalized));
            }
        }
        rules.extend(self.render_rule("deny", &["file-read*"], &nested_deny_filters));
        if !deny_only.is_empty() {
            rules.push("(allow file-read-metadata".into());
            rules.push("  (vnode-type DIRECTORY))".into());
        }
        rules.extend(self.move_blocking_rules(deny_only));
        let mut write_allow_filters = OrderedSet::default();
        for pattern in write_allow {
            write_allow_filters.insert(self.path_filter(&self.normalize_for_sandbox(pattern)));
        }
        rules.extend(self.render_rule(
            "allow",
            &["file-write-unlink", "file-write-create"],
            &write_allow_filters,
        ));
        rules
    }

    /// `generateWriteRules`: allow the write roots, then deny the write-deny
    /// roots and the mandatory denies, and block moves of all of them.
    fn write_rules(&self, allow_only: &[String], deny_within_allow: &[String]) -> Vec<String> {
        let mut rules = Vec::new();
        let mut allow_filters = OrderedSet::default();
        for pattern in allow_only {
            allow_filters.insert(self.path_filter(&self.normalize_for_sandbox(pattern)));
        }
        rules.extend(self.render_rule("allow", &["file-write*"], &allow_filters));
        let deny_paths: Vec<String> = deny_within_allow
            .iter()
            .cloned()
            .chain(self.mandatory_deny_patterns())
            .collect();
        let mut deny_filters = OrderedSet::default();
        for pattern in &deny_paths {
            deny_filters.insert(self.path_filter(&self.normalize_for_sandbox(pattern)));
        }
        rules.extend(self.render_rule("deny", &["file-write*"], &deny_filters));
        rules.extend(self.move_blocking_rules(&deny_paths));
        rules
    }

    /// `renderRule`: nothing for an empty filter set, since a rule without a
    /// filter would match every path.
    fn render_rule(&self, action: &str, operations: &[&str], filters: &OrderedSet) -> Vec<String> {
        if filters.0.is_empty() {
            return Vec::new();
        }
        let mut lines = vec![format!("({action} {}", operations.join(" "))];
        lines.extend(filters.0.iter().map(|filter| format!("  {filter}")));
        lines.push(format!("  (with message \"{}\"))", self.log_tag));
        lines
    }
}

/// `getAncestorDirectories`: every ancestor of `path` below `/`.
fn ancestor_directories(path: &str) -> Vec<String> {
    let mut ancestors = Vec::new();
    let mut current = dirname(path);
    while current != "/" {
        let parent = dirname(&current);
        ancestors.push(current);
        current = parent;
    }
    ancestors
}

/// sandbox-runtime's `escapePath`: `JSON.stringify`.
fn quote(value: &str) -> String {
    serde_json::to_string(value).expect("serializing a string to JSON cannot fail")
}
