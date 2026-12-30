//! One compile resolves each path at most once: sandbox-runtime's shape asks
//! for the same paths many times per profile.

use guard_sbpl::{CompileInput, ExecSpec, PathResolver, compile};
use serde_json::json;
use std::cell::RefCell;
use std::collections::HashMap;
use std::io;

/// Resolves every path to itself, except paths under `/missing`, which do
/// not exist; counts the calls per path.
#[derive(Default)]
struct CountingResolver {
    calls: RefCell<HashMap<String, usize>>,
}

const MISSING: &str = "/missing";

impl PathResolver for CountingResolver {
    fn realpath(&self, path: &str) -> io::Result<String> {
        *self.calls.borrow_mut().entry(path.to_owned()).or_default() += 1;
        if path.starts_with(MISSING) {
            return Err(io::Error::new(io::ErrorKind::NotFound, path.to_owned()));
        }
        Ok(path.to_owned())
    }
}

#[test]
fn each_path_is_resolved_once_per_compile_and_failures_are_remembered() {
    let missing_root = format!("{MISSING}/root");
    let spec = ExecSpec::from_json(
        &json!({
            "version": 1,
            "argv": ["/bin/sh"],
            "cwd": "/work/src",
            "sessionRoot": "/work",
            "home": "/Users/someone",
            "logTag": "cache-test",
            "env": { "TMPDIR": "/private/tmp/pi-guard-x", "SANDBOX_RUNTIME": "1" },
            "filesystem": {
                "readAllowRoots": ["/work"],
                "readDenyRoots": ["/work/secret", missing_root, "/work/**/.env"],
                "writeAllowRoots": ["/work", missing_root],
                "writeDenyRoots": ["/work/secret"]
            },
            "network": { "mode": "deny", "allowLocalBinding": false },
            "allowAppleEvents": false,
            "allowMachLookup": []
        })
        .to_string(),
    )
    .expect("valid spec");
    let resolver = CountingResolver::default();

    let profile = compile(&CompileInput {
        spec: &spec,
        resolved_session_root: "/work",
        resolver: &resolver,
    })
    .expect("compiles");

    let calls = resolver.calls.borrow();
    for path in ["/work/secret", missing_root.as_str()] {
        assert_eq!(calls.get(path), Some(&1), "{path} resolved {calls:?}");
    }
    let repeated: Vec<_> = calls.iter().filter(|(_, count)| **count > 1).collect();
    assert!(repeated.is_empty(), "resolved more than once: {repeated:?}");
    // A path that does not exist keeps its spelling every time it appears.
    let missing_filter = format!("(subpath {})", json!(missing_root));
    assert!(profile.as_str().matches(&missing_filter).count() > 1);
}
