//! The `ExecSpec` contract (D32, `phase-4-contracts.md` "Exec spec"): the
//! platform-neutral description of one sandboxed shell run.

use serde::{Deserialize, Serialize};
use std::fmt;

/// The only `ExecSpec` version this crate understands.
pub const EXEC_SPEC_VERSION: u32 = 1;

/// One sandboxed shell run, as the core produces it from policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ExecSpec {
    pub version: u32,
    /// The command to run, `argv[0]` an absolute executable path.
    pub argv: Vec<String>,
    /// The working directory the command runs in.
    pub cwd: String,
    /// The session's root, where sandbox-runtime's mandatory denies (its
    /// dangerous files and directories) are anchored, whatever the cwd.
    pub session_root: String,
    /// The session user's home, supplied by the daemon: the root of
    /// sandbox-runtime's default `~/.npm/_logs` and `~/.claude/debug` write
    /// paths. `guard-exec` never reads its own environment for it.
    pub home: String,
    /// The run's unique tag, which the profile puts in every denial message
    /// so the daemon can attribute kernel denials to this run.
    pub log_tag: String,
    /// Set over the inherited environment; nothing else is added.
    pub env: ExecEnvironment,
    pub filesystem: FilesystemSpec,
    pub network: NetworkSpec,
    /// Permit Apple Events and LaunchServices handoffs (for example `open`).
    pub allow_apple_events: bool,
    /// Exact Mach service names. A `*` is refused: sandbox-runtime reads a
    /// trailing one as a prefix, which no runtime requirement grants.
    pub allow_mach_lookup: Vec<String>,
}

/// The environment overlay: what sandbox-runtime 0.0.71's macOS wrapper sets
/// for pi-guard's config, without its proxy variables. Closed: no other
/// variable can appear.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecEnvironment {
    /// The session's Guard scratch directory.
    #[serde(rename = "TMPDIR")]
    pub tmpdir: String,
    #[serde(rename = "SANDBOX_RUNTIME")]
    pub sandbox_runtime: SandboxRuntimeMarker,
    /// Present exactly when network is denied with local binding: the
    /// session's inherited value with [`JAVA_PREFER_IPV4_STACK`] appended.
    #[serde(
        rename = "JAVA_TOOL_OPTIONS",
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub java_tool_options: Option<String>,
}

/// `SANDBOX_RUNTIME`'s only value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SandboxRuntimeMarker {
    #[serde(rename = "1")]
    On,
}

/// The flag `JAVA_TOOL_OPTIONS` must contain: Seatbelt's loopback filter
/// does not match the IPv4-mapped IPv6 addresses Java's dual-stack sockets
/// use.
pub const JAVA_PREFER_IPV4_STACK: &str = "-Djava.net.preferIPv4Stack=true";

impl ExecEnvironment {
    /// The variables to set, in a fixed order.
    pub fn variables(&self) -> Vec<(&'static str, String)> {
        let mut variables = vec![
            ("TMPDIR", self.tmpdir.clone()),
            ("SANDBOX_RUNTIME", wire_value(&self.sandbox_runtime)),
        ];
        if let Some(options) = &self.java_tool_options {
            variables.push(("JAVA_TOOL_OPTIONS", options.clone()));
        }
        variables
    }
}

/// A unit enum's wire string, so each value is spelled once, in its serde
/// attribute.
fn wire_value<T: Serialize>(value: &T) -> String {
    match serde_json::to_value(value) {
        Ok(serde_json::Value::String(text)) => text,
        other => unreachable!("a unit enum serializes to a string, got {other:?}"),
    }
}

/// An optional field that, when present, must hold a value: `null` is
/// refused, as the JSON Schema refuses it.
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FilesystemSpec {
    pub read_allow_roots: Vec<String>,
    pub read_deny_roots: Vec<String>,
    pub write_allow_roots: Vec<String>,
    pub write_deny_roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NetworkSpec {
    pub mode: NetworkMode,
    /// Permit local listeners and loopback connections. Only meaningful when
    /// `mode` is `deny`; `allow` already permits all networking.
    pub allow_local_binding: bool,
}

impl NetworkSpec {
    /// Network denied with local listeners and loopback connections allowed:
    /// the one mode that carries `JAVA_TOOL_OPTIONS` and gets the loopback
    /// rules.
    pub fn denies_with_local_binding(&self) -> bool {
        self.mode == NetworkMode::Deny && self.allow_local_binding
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NetworkMode {
    Allow,
    Deny,
}

/// The spec field a validation error refers to, named as on the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpecField {
    Argv,
    Cwd,
    SessionRoot,
    Home,
    Tmpdir,
    JavaToolOptions,
    ReadAllowRoots,
    ReadDenyRoots,
    WriteAllowRoots,
    WriteDenyRoots,
    AllowMachLookup,
}

impl SpecField {
    pub fn wire_name(self) -> &'static str {
        match self {
            SpecField::Argv => "argv",
            SpecField::Cwd => "cwd",
            SpecField::SessionRoot => "sessionRoot",
            SpecField::Home => "home",
            SpecField::Tmpdir => "env.TMPDIR",
            SpecField::JavaToolOptions => "env.JAVA_TOOL_OPTIONS",
            SpecField::ReadAllowRoots => "filesystem.readAllowRoots",
            SpecField::ReadDenyRoots => "filesystem.readDenyRoots",
            SpecField::WriteAllowRoots => "filesystem.writeAllowRoots",
            SpecField::WriteDenyRoots => "filesystem.writeDenyRoots",
            SpecField::AllowMachLookup => "allowMachLookup",
        }
    }
}

/// Why a spec was rejected. Each variant is a distinct, stable code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpecError {
    /// The JSON did not match the schema (unknown field, wrong type, missing field).
    Malformed {
        message: String,
    },
    UnsupportedVersion {
        found: u32,
    },
    EmptyArgv,
    /// A path, or `argv[0]`, is not absolute.
    RelativePath {
        field: SpecField,
        path: String,
    },
    /// A path has `.`/`..` segments, repeated or trailing separators.
    UnnormalizedPath {
        field: SpecField,
        path: String,
    },
    /// A string contains a NUL byte, which no path or exec argument can hold.
    NulByte {
        field: SpecField,
        value: String,
    },
    EmptyMachService,
    /// A Mach service holds a `*`, which would make it a prefix.
    MachServiceWildcard {
        service: String,
    },
    /// A root or Mach service is listed twice.
    Duplicate {
        field: SpecField,
        value: String,
    },
    /// The log tag is empty, too long, or has a character outside
    /// [`LOG_TAG_CHARACTERS`]: it is written into the profile unquoted.
    InvalidLogTag {
        tag: String,
    },
    /// `JAVA_TOOL_OPTIONS` does not contain [`JAVA_PREFER_IPV4_STACK`].
    JavaToolOptionsWithoutFlag {
        value: String,
    },
    /// `JAVA_TOOL_OPTIONS` is absent with network denied and local binding
    /// on, or present otherwise.
    JavaToolOptionsMismatch {
        local_binding: bool,
    },
}

/// The characters a log tag may hold: base64's and `_` and `-`, none of
/// which can end the SBPL string the tag is written into.
pub const LOG_TAG_CHARACTERS: &str =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_-";

/// The longest log tag accepted.
pub const LOG_TAG_MAX_LENGTH: usize = 256;

impl SpecError {
    /// A stable machine-readable code for callers and JSON reports.
    pub fn code(&self) -> &'static str {
        match self {
            SpecError::Malformed { .. } => "spec_malformed",
            SpecError::UnsupportedVersion { .. } => "spec_unsupported_version",
            SpecError::EmptyArgv => "spec_empty_argv",
            SpecError::RelativePath { .. } => "spec_relative_path",
            SpecError::UnnormalizedPath { .. } => "spec_unnormalized_path",
            SpecError::NulByte { .. } => "spec_nul_byte",
            SpecError::EmptyMachService => "spec_empty_mach_service",
            SpecError::MachServiceWildcard { .. } => "spec_mach_service_wildcard",
            SpecError::Duplicate { .. } => "spec_duplicate",
            SpecError::InvalidLogTag { .. } => "spec_invalid_log_tag",
            SpecError::JavaToolOptionsWithoutFlag { .. } => "spec_java_tool_options_without_flag",
            SpecError::JavaToolOptionsMismatch { .. } => "spec_java_tool_options_mismatch",
        }
    }
}

impl fmt::Display for SpecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SpecError::Malformed { message } => write!(f, "malformed ExecSpec: {message}"),
            SpecError::UnsupportedVersion { found } => write!(
                f,
                "unsupported ExecSpec version {found}; expected {EXEC_SPEC_VERSION}"
            ),
            SpecError::EmptyArgv => write!(f, "ExecSpec argv is empty"),
            SpecError::RelativePath { field, path } => write!(
                f,
                "ExecSpec {} must be absolute: {path:?}",
                field.wire_name()
            ),
            SpecError::UnnormalizedPath { field, path } => write!(
                f,
                "ExecSpec {} must be normalized (no '.', '..', repeated or trailing '/'): {path:?}",
                field.wire_name()
            ),
            SpecError::NulByte { field, value } => write!(
                f,
                "ExecSpec {} contains a NUL byte: {value:?}",
                field.wire_name()
            ),
            SpecError::EmptyMachService => {
                write!(f, "ExecSpec allowMachLookup contains an empty service name")
            }
            SpecError::MachServiceWildcard { service } => write!(
                f,
                "ExecSpec allowMachLookup must name exact services, not a prefix: {service:?}"
            ),
            SpecError::Duplicate { field, value } => write!(
                f,
                "ExecSpec {} lists {value:?} more than once",
                field.wire_name()
            ),
            SpecError::InvalidLogTag { tag } => write!(
                f,
                "ExecSpec logTag must be 1 to {LOG_TAG_MAX_LENGTH} of {LOG_TAG_CHARACTERS:?}: {tag:?}"
            ),
            SpecError::JavaToolOptionsWithoutFlag { value } => write!(
                f,
                "ExecSpec env.JAVA_TOOL_OPTIONS must contain {JAVA_PREFER_IPV4_STACK:?}: {value:?}"
            ),
            SpecError::JavaToolOptionsMismatch { local_binding } => write!(
                f,
                "ExecSpec env.JAVA_TOOL_OPTIONS must be present exactly when network is denied with local binding (denied with local binding: {local_binding})"
            ),
        }
    }
}

impl std::error::Error for SpecError {}

impl ExecSpec {
    /// Parse and validate a JSON `ExecSpec`.
    pub fn from_json(json: &str) -> Result<ExecSpec, SpecError> {
        let spec: ExecSpec = serde_json::from_str(json).map_err(|error| SpecError::Malformed {
            message: error.to_string(),
        })?;
        spec.validate()?;
        Ok(spec)
    }

    /// Check the invariants serde cannot: the version, absolute normalized
    /// paths, and a non-empty argv with an absolute executable; no NUL in an
    /// argument, Mach service or `JAVA_TOOL_OPTIONS`; a log tag that is
    /// non-empty, at most [`LOG_TAG_MAX_LENGTH`] characters from
    /// [`LOG_TAG_CHARACTERS`]; `JAVA_TOOL_OPTIONS` containing
    /// [`JAVA_PREFER_IPV4_STACK`] and present exactly when the network is
    /// denied with local binding; no empty or wildcard Mach service; and no
    /// duplicate filesystem roots or Mach services.
    pub fn validate(&self) -> Result<(), SpecError> {
        if self.version != EXEC_SPEC_VERSION {
            return Err(SpecError::UnsupportedVersion {
                found: self.version,
            });
        }
        let executable = self.argv.first().ok_or(SpecError::EmptyArgv)?;
        for argument in &self.argv {
            reject_nul(SpecField::Argv, argument)?;
        }
        validate_path(SpecField::Argv, executable)?;
        validate_path(SpecField::Cwd, &self.cwd)?;
        validate_path(SpecField::SessionRoot, &self.session_root)?;
        validate_path(SpecField::Home, &self.home)?;
        let tag = &self.log_tag;
        if tag.is_empty()
            || tag.len() > LOG_TAG_MAX_LENGTH
            || !tag
                .chars()
                .all(|character| LOG_TAG_CHARACTERS.contains(character))
        {
            return Err(SpecError::InvalidLogTag { tag: tag.clone() });
        }
        validate_path(SpecField::Tmpdir, &self.env.tmpdir)?;
        if let Some(options) = &self.env.java_tool_options {
            reject_nul(SpecField::JavaToolOptions, options)?;
            if !options.contains(JAVA_PREFER_IPV4_STACK) {
                return Err(SpecError::JavaToolOptionsWithoutFlag {
                    value: options.clone(),
                });
            }
        }
        let local_binding = self.network.denies_with_local_binding();
        if self.env.java_tool_options.is_some() != local_binding {
            return Err(SpecError::JavaToolOptionsMismatch { local_binding });
        }
        let filesystem = &self.filesystem;
        for (field, roots) in [
            (SpecField::ReadAllowRoots, &filesystem.read_allow_roots),
            (SpecField::ReadDenyRoots, &filesystem.read_deny_roots),
            (SpecField::WriteAllowRoots, &filesystem.write_allow_roots),
            (SpecField::WriteDenyRoots, &filesystem.write_deny_roots),
        ] {
            for root in roots {
                validate_path(field, root)?;
            }
            reject_duplicates(field, roots)?;
        }
        for service in &self.allow_mach_lookup {
            if service.is_empty() {
                return Err(SpecError::EmptyMachService);
            }
            reject_nul(SpecField::AllowMachLookup, service)?;
            if service.contains('*') {
                return Err(SpecError::MachServiceWildcard {
                    service: service.clone(),
                });
            }
        }
        reject_duplicates(SpecField::AllowMachLookup, &self.allow_mach_lookup)?;
        Ok(())
    }
}

/// Each root and Mach service appears once, as the JSON Schema's
/// `uniqueItems` requires.
fn reject_duplicates(field: SpecField, values: &[String]) -> Result<(), SpecError> {
    let mut seen = std::collections::HashSet::new();
    for value in values {
        if !seen.insert(value) {
            return Err(SpecError::Duplicate {
                field,
                value: value.clone(),
            });
        }
    }
    Ok(())
}

fn reject_nul(field: SpecField, value: &str) -> Result<(), SpecError> {
    if value.contains('\0') {
        return Err(SpecError::NulByte {
            field,
            value: value.to_owned(),
        });
    }
    Ok(())
}

/// Absolute, and already in the form `path.resolve` produces: sandbox-runtime
/// only resolves relative paths, so an unnormalized absolute path would reach
/// the profile verbatim and match nothing Seatbelt sees.
fn validate_path(field: SpecField, path: &str) -> Result<(), SpecError> {
    reject_nul(field, path)?;
    if !path.starts_with('/') {
        return Err(SpecError::RelativePath {
            field,
            path: path.to_owned(),
        });
    }
    if path == "/" {
        return Ok(());
    }
    let normalized = path[1..]
        .split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..");
    if !normalized {
        return Err(SpecError::UnnormalizedPath {
            field,
            path: path.to_owned(),
        });
    }
    Ok(())
}
