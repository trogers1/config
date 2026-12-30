//! Reads a JSON array of candidate `ExecSpec`s on stdin and prints, for
//! each, whether `ExecSpec::from_json` accepts it: `{"ok": true}` or
//! `{"ok": false, "code": ...}`. The array is split into raw JSON texts
//! without decoding them, so a candidate the parser refuses outright (an
//! unpaired surrogate escape, say) gets its own verdict. The TypeScript parity test
//! (`integrationTests/execSpecParity.test.ts`) feeds it the protocol's
//! valid and invalid samples to hold the Rust parser to the TypeBox schema.
//! An example, so it is never part of a build of the library or guard-exec.

use guard_sbpl::ExecSpec;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use std::io::Read;

fn main() {
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .expect("read candidates from stdin");
    let candidates: Vec<&RawValue> = serde_json::from_str(&input).expect("stdin is a JSON array");
    let verdicts: Vec<Value> = candidates
        .iter()
        .map(|candidate| match ExecSpec::from_json(candidate.get()) {
            Ok(_) => json!({ "ok": true }),
            Err(error) => json!({ "ok": false, "code": error.code() }),
        })
        .collect();
    println!("{}", Value::Array(verdicts));
}
