//! This crate's protocol constants and code sets against the emitted JSON
//! Schemas (`schemas/protocol/*.json`), which are generated from the
//! TypeBox schemas in `modules/protocol.lib/`. A change to either side that
//! the other does not follow fails here.

use guard_client::{
    ConnectionErrorCode, EPOCH_HEX_DIGITS, MAX_SOFTWARE_FIELD_LENGTH, PROTOCOL_VERSION,
    ResponseErrorCode,
};
use serde_json::Value;
use std::collections::BTreeSet;

const HANDSHAKE: &str = include_str!("../../../../schemas/protocol/handshake.json");
const ERROR: &str = include_str!("../../../../schemas/protocol/error.json");
const RESPONSE: &str = include_str!("../../../../schemas/protocol/response.json");
const EXEC_REDEEM: &str = "exec.redeem";

fn parse(text: &str) -> Value {
    serde_json::from_str(text).expect("an emitted schema is JSON")
}

/// The member of an `anyOf` whose `properties.type.const` is `frame_type`.
fn handshake_frame(frame_type: &str) -> Value {
    let schema = parse(HANDSHAKE);
    schema["anyOf"]
        .as_array()
        .expect("handshake.json is an anyOf")
        .iter()
        .find(|member| member["properties"]["type"]["const"] == frame_type)
        .unwrap_or_else(|| panic!("no {frame_type} in handshake.json"))
        .clone()
}

fn strings(values: &Value) -> BTreeSet<String> {
    values
        .as_array()
        .expect("an array")
        .iter()
        .map(|value| value.as_str().expect("a string").to_owned())
        .collect()
}

#[test]
fn the_protocol_version_is_the_schemas() {
    for frame_type in ["hello", "welcome"] {
        let version = &handshake_frame(frame_type)["properties"]["protocol"]["const"];
        assert_eq!(version, &Value::from(PROTOCOL_VERSION), "{frame_type}");
    }
}

#[test]
fn the_hello_limits_and_epoch_shape_are_the_schemas() {
    let hello = handshake_frame("hello");
    for field in ["name", "version"] {
        assert_eq!(
            hello["properties"]["client"]["properties"][field]["maxLength"],
            Value::from(MAX_SOFTWARE_FIELD_LENGTH),
            "{field}"
        );
    }
    let welcome = handshake_frame("welcome");
    assert_eq!(
        welcome["properties"]["epoch"]["pattern"],
        Value::from(format!("^[0-9a-f]{{{EPOCH_HEX_DIGITS}}}$"))
    );
}

#[test]
fn the_connection_error_codes_are_the_schemas() {
    let schema = parse(ERROR);
    let wire = strings(&schema["properties"]["error"]["properties"]["code"]["enum"]);
    let known: BTreeSet<String> = ConnectionErrorCode::ALL
        .iter()
        .map(|code| code.as_str().to_owned())
        .collect();
    assert_eq!(known, wire);
    assert_eq!(ConnectionErrorCode::ALL.len(), wire.len(), "duplicates");
}

#[test]
fn the_exec_redeem_failure_codes_are_the_schemas() {
    let schema = parse(RESPONSE);
    let redeem = schema["anyOf"]
        .as_array()
        .expect("response.json is an anyOf")
        .iter()
        .find(|method| method["title"] == EXEC_REDEEM)
        .expect("response.json has exec.redeem");
    let failed = redeem["anyOf"]
        .as_array()
        .expect("exec.redeem is an anyOf")
        .iter()
        .find(|member| member["properties"]["ok"]["const"] == false)
        .expect("exec.redeem has a failed response");
    let wire = strings(&failed["properties"]["error"]["properties"]["code"]["enum"]);
    let known: BTreeSet<String> = ResponseErrorCode::ALL
        .iter()
        .map(|code| code.as_str().to_owned())
        .collect();
    assert_eq!(known, wire);
    assert_eq!(ResponseErrorCode::ALL.len(), wire.len(), "duplicates");
}
