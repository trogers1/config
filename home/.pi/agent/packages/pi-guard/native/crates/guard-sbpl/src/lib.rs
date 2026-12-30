//! `guard-sbpl` compiles a pi-guard [`ExecSpec`] (D32) to the Seatbelt profile
//! sandbox-runtime 0.0.71 generates on macOS for the same policy through
//! pi-guard's `toRuntimeConfig`. The oracle test
//! (`integrationTests/sbplOracle.test.ts`) holds it to that.
//!
//! The compiler reads nothing from its own process: the facts sandbox-runtime
//! discovers at wrap time (home directory, its working directory, symlink
//! resolution) arrive through [`CompileInput`] and [`PathResolver`].

mod compile;
mod glob;
mod paths;
mod spec;

pub use compile::{CompileError, CompileInput, Sbpl, compile};
pub use paths::{NodeRealpath, PathResolver};
pub use spec::{
    EXEC_SPEC_VERSION, ExecEnvironment, ExecSpec, FilesystemSpec, JAVA_PREFER_IPV4_STACK,
    LOG_TAG_CHARACTERS, LOG_TAG_MAX_LENGTH, NetworkMode, NetworkSpec, SandboxRuntimeMarker,
    SpecError, SpecField,
};
