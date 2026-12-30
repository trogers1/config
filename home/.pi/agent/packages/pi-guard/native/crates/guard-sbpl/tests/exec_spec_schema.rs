//! Holds the Rust `ExecSpec` types and constants to the emitted JSON Schema
//! (`schemas/protocol/exec-spec.json`, generated from the core's
//! `execSpecSchema`): the same fields, the same required fields, and the
//! same constants. The TypeScript parity test (`execSpecParity.test.ts`)
//! compares verdicts on samples; this catches a drift no sample exercises.
//!
//! The schema is a union keyed on the network: one variant for network
//! denied with local binding, whose environment requires
//! `JAVA_TOOL_OPTIONS`, and one for every other network, whose environment
//! has no such field.

use guard_sbpl::{
    EXEC_SPEC_VERSION, ExecEnvironment, ExecSpec, FilesystemSpec, JAVA_PREFER_IPV4_STACK,
    LOG_TAG_CHARACTERS, LOG_TAG_MAX_LENGTH, NetworkMode, NetworkSpec, SandboxRuntimeMarker,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

const SCHEMA: &str = include_str!("../../../../schemas/protocol/exec-spec.json");
const JAVA_TOOL_OPTIONS: &str = "JAVA_TOOL_OPTIONS";

fn schema() -> Value {
    serde_json::from_str(SCHEMA).expect("exec-spec.json is JSON")
}

fn object(value: &Value) -> &Map<String, Value> {
    value
        .as_object()
        .unwrap_or_else(|| panic!("expected an object schema, got {value}"))
}

/// The schema's variants, each an object schema.
fn variants(schema: &Value) -> Vec<&Map<String, Value>> {
    schema["anyOf"]
        .as_array()
        .expect("the schema is a union")
        .iter()
        .map(object)
        .collect()
}

fn property<'schema>(object: &'schema Map<String, Value>, name: &str) -> &'schema Value {
    &object["properties"][name]
}

fn property_names(object: &Map<String, Value>) -> BTreeSet<String> {
    object["properties"]
        .as_object()
        .expect("properties")
        .keys()
        .cloned()
        .collect()
}

fn required_names(object: &Map<String, Value>) -> BTreeSet<String> {
    object["required"]
        .as_array()
        .expect("required")
        .iter()
        .map(|name| name.as_str().expect("a field name").to_owned())
        .collect()
}

/// The variant whose environment requires `JAVA_TOOL_OPTIONS`, then the other.
fn local_binding_and_other(schema: &Value) -> (&Map<String, Value>, &Map<String, Value>) {
    let (local, other): (Vec<_>, Vec<_>) = variants(schema).into_iter().partition(|variant| {
        required_names(object(property(variant, "env"))).contains(JAVA_TOOL_OPTIONS)
    });
    match (local.as_slice(), other.as_slice()) {
        ([local], [other]) => (local, other),
        _ => panic!("expected one variant with JAVA_TOOL_OPTIONS and one without"),
    }
}

/// Each network alternative a variant allows, as object schemas.
fn network_alternatives(variant: &Map<String, Value>) -> Vec<&Map<String, Value>> {
    let network = property(variant, "network");
    match network["anyOf"].as_array() {
        Some(alternatives) => alternatives.iter().map(object).collect(),
        None => vec![object(network)],
    }
}

/// The field names `value` serializes with.
fn serialized_names<T: Serialize>(value: &T) -> BTreeSet<String> {
    match serde_json::to_value(value).expect("serializes") {
        Value::Object(fields) => fields.keys().cloned().collect(),
        other => panic!("expected an object, got {other}"),
    }
}

fn wire<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("serializes")
}

fn environment(java_tool_options: Option<String>) -> ExecEnvironment {
    ExecEnvironment {
        tmpdir: "/private/tmp/pi-guard-x".to_owned(),
        sandbox_runtime: SandboxRuntimeMarker::On,
        java_tool_options,
    }
}

fn filesystem() -> FilesystemSpec {
    FilesystemSpec {
        read_allow_roots: vec![],
        read_deny_roots: vec![],
        write_allow_roots: vec![],
        write_deny_roots: vec![],
    }
}

/// Every `NetworkMode`. The `match` has no wildcard arm, so a new variant
/// fails to compile here until it is listed.
fn every_network_mode() -> [NetworkMode; 2] {
    let listed = [NetworkMode::Allow, NetworkMode::Deny];
    for mode in listed {
        match mode {
            NetworkMode::Allow | NetworkMode::Deny => {}
        }
    }
    listed
}

fn network() -> NetworkSpec {
    NetworkSpec {
        mode: NetworkMode::Deny,
        allow_local_binding: false,
    }
}

fn spec() -> ExecSpec {
    ExecSpec {
        version: EXEC_SPEC_VERSION,
        argv: vec!["/bin/zsh".to_owned()],
        cwd: "/abs".to_owned(),
        session_root: "/abs".to_owned(),
        home: "/Users/someone".to_owned(),
        log_tag: "tag".to_owned(),
        env: environment(None),
        filesystem: filesystem(),
        network: network(),
        allow_apple_events: false,
        allow_mach_lookup: vec![],
    }
}

/// The characters a bracket class such as `[A-Za-z0-9+/=_-]` matches: single
/// characters and `a-b` ranges, with a `-` at either end taken literally.
fn bracket_class(class: &str) -> BTreeSet<char> {
    let characters: Vec<char> = class.chars().collect();
    let mut matched = BTreeSet::new();
    let mut index = 0;
    while index < characters.len() {
        let character = characters[index];
        assert!(
            character != '\\' && character != '^' && character != ']',
            "bracket_class reads only plain characters and ranges, not {character:?} in {class:?}"
        );
        if index + 2 < characters.len() && characters[index + 1] == '-' {
            matched.extend(character..=characters[index + 2]);
            index += 3;
        } else {
            matched.insert(character);
            index += 1;
        }
    }
    matched
}

#[test]
fn every_variant_has_the_specs_fields_all_required() {
    let schema = schema();
    let fields = serialized_names(&spec());
    for variant in variants(&schema) {
        assert_eq!(property_names(variant), fields);
        assert_eq!(required_names(variant), fields);
        assert_eq!(variant["additionalProperties"], json!(false));
    }
}

#[test]
fn java_tool_options_is_required_exactly_with_network_denied_and_local_binding() {
    let schema = schema();
    let (local, other) = local_binding_and_other(&schema);
    let with_java = serialized_names(&environment(Some(JAVA_PREFER_IPV4_STACK.to_owned())));
    let without_java = serialized_names(&environment(None));
    for (variant, fields) in [(local, &with_java), (other, &without_java)] {
        let env = object(property(variant, "env"));
        assert_eq!(&property_names(env), fields);
        assert_eq!(&required_names(env), fields);
        assert_eq!(env["additionalProperties"], json!(false));
    }

    let networks = |variant| -> BTreeSet<String> {
        network_alternatives(variant)
            .iter()
            .map(|network| {
                let local_binding = property(network, "allowLocalBinding");
                format!(
                    "{} {}",
                    property(network, "mode")["const"],
                    local_binding.get("const").unwrap_or(&local_binding["type"])
                )
            })
            .collect()
    };
    let deny = wire(&NetworkMode::Deny);
    let allow = wire(&NetworkMode::Allow);
    assert_eq!(networks(local), BTreeSet::from([format!("{deny} true")]));
    assert_eq!(
        networks(other),
        BTreeSet::from([format!("{deny} false"), format!("{allow} \"boolean\"")])
    );
}

#[test]
fn filesystem_and_network_have_the_specs_fields_all_required() {
    let schema = schema();
    for variant in variants(&schema) {
        let filesystem_schema = object(property(variant, "filesystem"));
        let mut objects = vec![(filesystem_schema, serialized_names(&filesystem()))];
        objects.extend(
            network_alternatives(variant)
                .into_iter()
                .map(|alternative| (alternative, serialized_names(&network()))),
        );
        for (object, fields) in objects {
            assert_eq!(property_names(object), fields);
            assert_eq!(required_names(object), fields);
            assert_eq!(object["additionalProperties"], json!(false));
        }
    }
}

#[test]
fn the_constants_match_the_schema() {
    let schema = schema();
    let (local, _) = local_binding_and_other(&schema);
    let mut modes = BTreeSet::new();
    for variant in variants(&schema) {
        assert_eq!(
            property(variant, "version")["const"],
            json!(EXEC_SPEC_VERSION)
        );
        assert_eq!(
            property(object(property(variant, "env")), "SANDBOX_RUNTIME")["const"],
            wire(&SandboxRuntimeMarker::On)
        );
        modes.extend(
            network_alternatives(variant)
                .iter()
                .map(|network| property(network, "mode")["const"].to_string()),
        );

        let log_tag = object(property(variant, "logTag"));
        assert_eq!(log_tag["maxLength"], json!(LOG_TAG_MAX_LENGTH));
        assert_eq!(log_tag["minLength"], json!(1));
        let pattern = log_tag["pattern"].as_str().expect("logTag pattern");
        let class = pattern
            .strip_prefix("^[")
            .and_then(|rest| rest.strip_suffix("]+$"))
            .unwrap_or_else(|| panic!("logTag pattern is not one bracket class: {pattern}"));
        assert_eq!(
            bracket_class(class),
            LOG_TAG_CHARACTERS.chars().collect::<BTreeSet<char>>()
        );
    }
    let rust_modes: BTreeSet<String> = every_network_mode()
        .iter()
        .map(|mode| wire(mode).to_string())
        .collect();
    assert_eq!(modes, rust_modes);

    let java = property(object(property(local, "env")), JAVA_TOOL_OPTIONS)["pattern"]
        .as_str()
        .expect("JAVA_TOOL_OPTIONS pattern");
    assert!(
        java.contains(&JAVA_PREFER_IPV4_STACK.replace('.', "\\.")),
        "{java} does not require {JAVA_PREFER_IPV4_STACK}"
    );
}
