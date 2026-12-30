//! `ExecSpec` parsing and validation through the public API. Profile
//! contents are held to sandbox-runtime by the oracle
//! (`integrationTests/sbplOracle.test.ts`), not restated here.

use guard_sbpl::{
    CompileError, CompileInput, EXEC_SPEC_VERSION, ExecSpec, JAVA_PREFER_IPV4_STACK,
    LOG_TAG_CHARACTERS, LOG_TAG_MAX_LENGTH, NodeRealpath, SpecError, SpecField, compile,
};
use serde_json::{Value, json};

fn valid_spec() -> Value {
    json!({
        "version": EXEC_SPEC_VERSION,
        "argv": ["/bin/zsh", "-c", "npm test"],
        "cwd": "/abs/path",
        "sessionRoot": "/abs/path",
        "home": "/Users/someone",
        "logTag": "CMD64_cGktZ3VhcmQtcnVuLTE=_END_",
        "env": { "TMPDIR": "/private/tmp/pi-guard-x", "SANDBOX_RUNTIME": "1" },
        "filesystem": {
            "readAllowRoots": [], "readDenyRoots": ["/abs/path/**/.env*"],
            "writeAllowRoots": ["/abs/path"], "writeDenyRoots": []
        },
        "network": { "mode": "deny", "allowLocalBinding": false },
        "allowAppleEvents": false,
        "allowMachLookup": []
    })
}

fn parse(value: &Value) -> Result<ExecSpec, SpecError> {
    ExecSpec::from_json(&value.to_string())
}

fn with(pointer: &str, replacement: Value) -> Value {
    let mut spec = valid_spec();
    *spec
        .pointer_mut(pointer)
        .expect("pointer names a spec field") = replacement;
    spec
}

#[test]
fn accepts_the_contract_example() {
    let spec = parse(&valid_spec()).expect("the contract example is valid");
    assert_eq!(spec.cwd, "/abs/path");
}

#[test]
fn rejects_any_version_but_1() {
    let error = parse(&with("/version", json!(2))).unwrap_err();
    assert_eq!(error, SpecError::UnsupportedVersion { found: 2 });
}

#[test]
fn rejects_unknown_and_missing_fields() {
    let mut unknown = valid_spec();
    unknown["proxy"] = json!({});
    assert_eq!(parse(&unknown).unwrap_err().code(), "spec_malformed");

    let mut nested_unknown = valid_spec();
    nested_unknown["network"]["allowedDomains"] = json!([]);
    assert_eq!(parse(&nested_unknown).unwrap_err().code(), "spec_malformed");

    let mut missing = valid_spec();
    missing
        .as_object_mut()
        .expect("spec is an object")
        .remove("allowMachLookup");
    assert_eq!(parse(&missing).unwrap_err().code(), "spec_malformed");

    let bad_mode = with("/network/mode", json!("proxy"));
    assert_eq!(parse(&bad_mode).unwrap_err().code(), "spec_malformed");
}

#[test]
fn the_environment_overlay_is_closed() {
    for java_tool_options in [
        JAVA_PREFER_IPV4_STACK.to_owned(),
        format!("-Xmx1g {JAVA_PREFER_IPV4_STACK}"),
        format!("{JAVA_PREFER_IPV4_STACK} -Xmx1g"),
    ] {
        let mut local = with("/network/allowLocalBinding", json!(true));
        local["env"]["JAVA_TOOL_OPTIONS"] = json!(java_tool_options);
        let spec = parse(&local).expect("JAVA_TOOL_OPTIONS holds the IPv4 flag");
        assert_eq!(
            spec.env.variables(),
            vec![
                ("TMPDIR", "/private/tmp/pi-guard-x".to_owned()),
                ("SANDBOX_RUNTIME", "1".to_owned()),
                ("JAVA_TOOL_OPTIONS", java_tool_options.clone()),
            ]
        );
    }
    let mut without_flag = with("/network/allowLocalBinding", json!(true));
    without_flag["env"]["JAVA_TOOL_OPTIONS"] = json!("-javaagent:/tmp/agent.jar");
    assert_eq!(
        parse(&without_flag).unwrap_err(),
        SpecError::JavaToolOptionsWithoutFlag {
            value: "-javaagent:/tmp/agent.jar".to_owned()
        }
    );
    let mut nul = with("/network/allowLocalBinding", json!(true));
    let with_nul = format!("-Xmx1g\0 {JAVA_PREFER_IPV4_STACK}");
    nul["env"]["JAVA_TOOL_OPTIONS"] = json!(with_nul);
    assert_eq!(
        parse(&nul).unwrap_err(),
        SpecError::NulByte {
            field: SpecField::JavaToolOptions,
            value: with_nul
        }
    );
    for (pointer, value) in [
        ("/env/PATH", json!("/usr/bin")),
        ("/env/SANDBOX_RUNTIME", json!("0")),
        ("/env/JAVA_TOOL_OPTIONS", json!(null)),
    ] {
        let mut spec = valid_spec();
        let (parent, key) = pointer.rsplit_once('/').expect("pointer has a key");
        spec.pointer_mut(parent).expect("parent exists")[key] = value;
        assert_eq!(
            parse(&spec).unwrap_err().code(),
            "spec_malformed",
            "{pointer}"
        );
    }
    let mut missing = valid_spec();
    missing
        .as_object_mut()
        .expect("spec is an object")
        .remove("env");
    assert_eq!(parse(&missing).unwrap_err().code(), "spec_malformed");
    assert_eq!(
        parse(&with("/env/TMPDIR", json!("tmp"))).unwrap_err(),
        SpecError::RelativePath {
            field: SpecField::Tmpdir,
            path: "tmp".into()
        }
    );
}

#[test]
fn the_log_tag_names_every_denial_and_cannot_leave_its_string() {
    let spec = parse(&valid_spec()).expect("valid");
    let profile = compile(&CompileInput {
        spec: &spec,
        resolved_session_root: "/abs/path",
        resolver: &NodeRealpath,
    })
    .expect("compiles");
    let message = format!("(with message \"{}\")", spec.log_tag);
    assert!(
        profile
            .as_str()
            .contains(&format!("; LogTag: {}\n", spec.log_tag))
    );
    assert!(
        profile
            .as_str()
            .contains(&format!("(deny default {message})"))
    );
    let denials = profile.as_str().matches("(with message ").count();
    assert_eq!(profile.as_str().matches(&message).count(), denials);

    let too_long = "a".repeat(LOG_TAG_MAX_LENGTH + 1);
    for tag in ["", "x\") (allow default", "x\ny", "x\\y", too_long.as_str()] {
        assert_eq!(
            parse(&with("/logTag", json!(tag))).unwrap_err(),
            SpecError::InvalidLogTag { tag: tag.into() }
        );
    }
    let longest = "a".repeat(LOG_TAG_MAX_LENGTH);
    parse(&with("/logTag", json!(longest))).expect("the longest tag is valid");
    parse(&with("/logTag", json!(LOG_TAG_CHARACTERS))).expect("every allowed character");
}

#[test]
fn rejects_relative_paths_in_every_path_field() {
    for (pointer, field) in [
        ("/cwd", SpecField::Cwd),
        ("/sessionRoot", SpecField::SessionRoot),
        ("/filesystem/readAllowRoots", SpecField::ReadAllowRoots),
        ("/filesystem/readDenyRoots", SpecField::ReadDenyRoots),
        ("/filesystem/writeAllowRoots", SpecField::WriteAllowRoots),
        ("/filesystem/writeDenyRoots", SpecField::WriteDenyRoots),
    ] {
        let relative = "relative/dir";
        let replacement = if !pointer.starts_with("/filesystem/") {
            json!(relative)
        } else {
            json!([relative])
        };
        assert_eq!(
            parse(&with(pointer, replacement)).unwrap_err(),
            SpecError::RelativePath {
                field,
                path: relative.into()
            }
        );
    }
    let tilde = "~/.ssh";
    assert_eq!(
        parse(&with("/filesystem/readDenyRoots", json!([tilde]))).unwrap_err(),
        SpecError::RelativePath {
            field: SpecField::ReadDenyRoots,
            path: tilde.into()
        }
    );
}

#[test]
fn rejects_unnormalized_paths() {
    for path in ["/a/../b", "/a/./b", "/a//b", "/a/b/"] {
        assert_eq!(
            parse(&with("/filesystem/writeAllowRoots", json!([path]))).unwrap_err(),
            SpecError::UnnormalizedPath {
                field: SpecField::WriteAllowRoots,
                path: path.into()
            }
        );
    }
}

#[test]
fn rejects_an_empty_argv_or_a_relative_executable() {
    assert_eq!(
        parse(&with("/argv", json!([]))).unwrap_err(),
        SpecError::EmptyArgv
    );
    assert_eq!(
        parse(&with("/argv", json!(["zsh", "-c", "true"]))).unwrap_err(),
        SpecError::RelativePath {
            field: SpecField::Argv,
            path: "zsh".into()
        }
    );
}

#[test]
fn rejects_duplicate_roots_and_services_and_an_unnormalized_executable() {
    assert_eq!(
        parse(&with("/filesystem/writeDenyRoots", json!(["/a", "/a"]))).unwrap_err(),
        SpecError::Duplicate {
            field: SpecField::WriteDenyRoots,
            value: "/a".into()
        }
    );
    assert_eq!(
        parse(&with("/allowMachLookup", json!(["com.x", "com.x"]))).unwrap_err(),
        SpecError::Duplicate {
            field: SpecField::AllowMachLookup,
            value: "com.x".into()
        }
    );
    assert_eq!(
        parse(&with("/argv", json!(["/bin/../bin/sh"]))).unwrap_err(),
        SpecError::UnnormalizedPath {
            field: SpecField::Argv,
            path: "/bin/../bin/sh".into()
        }
    );
}

#[test]
fn rejects_nul_bytes_and_empty_mach_services() {
    assert_eq!(
        parse(&with("/argv", json!(["/bin/sh", "a\u{0}b"])))
            .unwrap_err()
            .code(),
        "spec_nul_byte"
    );
    assert_eq!(
        parse(&with("/allowMachLookup", json!([""]))).unwrap_err(),
        SpecError::EmptyMachService
    );
}

#[test]
fn java_tool_options_is_present_exactly_when_network_is_denied_with_local_binding() {
    let local = with("/network/allowLocalBinding", json!(true));
    assert_eq!(
        parse(&local).unwrap_err(),
        SpecError::JavaToolOptionsMismatch {
            local_binding: true
        }
    );
    for (mode, allow_local_binding) in [("deny", false), ("allow", false), ("allow", true)] {
        let mut spec = with("/network/mode", json!(mode));
        spec["network"]["allowLocalBinding"] = json!(allow_local_binding);
        parse(&spec).expect("no JAVA_TOOL_OPTIONS without local binding under deny");
        spec["env"]["JAVA_TOOL_OPTIONS"] = json!(JAVA_PREFER_IPV4_STACK);
        assert_eq!(
            parse(&spec).unwrap_err(),
            SpecError::JavaToolOptionsMismatch {
                local_binding: false
            },
            "{mode} with local binding {allow_local_binding}"
        );
    }
}

#[test]
fn rejects_a_mach_service_prefix() {
    assert_eq!(
        parse(&with("/allowMachLookup", json!(["com.example.*"]))).unwrap_err(),
        SpecError::MachServiceWildcard {
            service: "com.example.*".into()
        }
    );
}

#[test]
fn compile_validates_specs_built_in_code_and_host_facts() {
    let mut spec = parse(&valid_spec()).expect("valid");
    let resolved_session_root = "/abs/path";
    spec.version = 3;
    let error = compile(&CompileInput {
        spec: &spec,
        resolved_session_root,
        resolver: &NodeRealpath,
    })
    .unwrap_err();
    assert_eq!(
        error,
        CompileError::InvalidSpec(SpecError::UnsupportedVersion { found: 3 })
    );

    spec.version = EXEC_SPEC_VERSION;
    let relative_home = ExecSpec {
        home: "someone".into(),
        ..spec.clone()
    };
    let error = compile(&CompileInput {
        spec: &relative_home,
        resolved_session_root,
        resolver: &NodeRealpath,
    })
    .unwrap_err();
    assert_eq!(
        error,
        CompileError::InvalidSpec(SpecError::RelativePath {
            field: SpecField::Home,
            path: relative_home.home.clone(),
        })
    );

    let error = compile(&CompileInput {
        spec: &spec,
        resolved_session_root: "abs/path",
        resolver: &NodeRealpath,
    })
    .unwrap_err();
    assert_eq!(error.code(), "host_relative_path");
}
