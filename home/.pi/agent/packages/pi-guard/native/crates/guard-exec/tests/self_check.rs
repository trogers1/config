//! The B6 self-check: it passes on a working host, and its controls make it
//! fail when the profile applies but does not deny, and when no sandbox can
//! apply at all. Run outside any agent sandbox.

mod common;

use common::*;
use guard_exec::{
    EXIT_SELF_CHECK_FAILED, SANDBOX_EXEC, check, guard_self_check_spec, self_check_with_spec,
};
use serde_json::Value;
use std::process::Command;

const ALL_CHECKS: [&str; 8] = [
    check::SANDBOX_EXEC_PRESENT,
    check::TRIVIAL_PROFILE_APPLIES,
    check::GUARD_PROFILE_APPLIES,
    check::DIRECT_WRITE_DENIED,
    check::SYMLINK_WRITE_DENIED,
    check::RENAME_INTO_DENIED,
    check::ALLOWED_WRITE_SUCCEEDS,
    check::DESCENDANT_INHERITS_DENY,
];

fn passed_by_id(report: &Value) -> Vec<(String, bool)> {
    report["checks"]
        .as_array()
        .expect("checks array")
        .iter()
        .map(|check| {
            (
                check["id"].as_str().expect("check id").to_owned(),
                check["passed"].as_bool().expect("check passed flag"),
            )
        })
        .collect()
}

#[test]
fn self_check_passes_and_reports_every_check() {
    assert_not_nested();
    let output = Command::new(GUARD_EXEC)
        .arg("--self-check")
        .output()
        .expect("run guard-exec --self-check");

    assert!(output.status.success(), "{}", stdout(&output));
    let report: Value = serde_json::from_str(stdout(&output).trim()).expect("JSON report");
    assert_eq!(report["ok"], Value::Bool(true));
    assert_eq!(
        passed_by_id(&report),
        ALL_CHECKS
            .iter()
            .map(|id| (id.to_string(), true))
            .collect::<Vec<_>>()
    );
}

/// The README's negative control: a profile that applies but does not deny
/// the Guard path fails S3 and S5, while S1, S2 and S4 still pass.
#[test]
fn a_profile_that_does_not_deny_fails_s3_and_s5() {
    assert_not_nested();
    let report = self_check_with_spec(|paths| {
        let mut spec = guard_self_check_spec(paths);
        spec.filesystem.write_deny_roots.clear();
        spec
    })
    .expect("self-check runs");

    assert!(!report.ok);
    let expected_failures = [
        check::DIRECT_WRITE_DENIED,
        check::SYMLINK_WRITE_DENIED,
        check::RENAME_INTO_DENIED,
        check::DESCENDANT_INHERITS_DENY,
    ];
    for result in &report.checks {
        assert_eq!(
            result.passed,
            !expected_failures.contains(&result.id),
            "{result:?}"
        );
    }
    assert_eq!(report.checks.len(), ALL_CHECKS.len());
}

/// A sandbox that cannot apply (Seatbelt does not nest) fails S2, and S3–S5
/// are reported failed without running rather than passing vacuously. (Under
/// an outer `(allow default)` profile macOS 27 still applies the trivial S1
/// profile, so S1's outcome depends on the outer sandbox and is not asserted;
/// inside the agent sandbox it fails too, per the Phase 1 results.)
#[test]
fn a_sandbox_that_cannot_apply_fails_closed() {
    assert_not_nested();
    let output = Command::new(SANDBOX_EXEC)
        .args([
            "-p",
            "(version 1)(allow default)",
            GUARD_EXEC,
            "--self-check",
        ])
        .output()
        .expect("run guard-exec --self-check inside a sandbox");

    assert_eq!(output.status.code(), Some(EXIT_SELF_CHECK_FAILED));
    let report: Value = serde_json::from_str(stdout(&output).trim()).expect("JSON report");
    assert_eq!(report["ok"], Value::Bool(false));
    assert_eq!(report["error"]["code"], "self_check_failed");
    let checks = report["checks"].as_array().expect("checks array");
    let result = |id: &str| {
        checks
            .iter()
            .find(|check| check["id"] == id)
            .unwrap_or_else(|| panic!("{id} missing from report"))
    };
    assert_eq!(result(check::SANDBOX_EXEC_PRESENT)["passed"], true);
    let guard_profile = result(check::GUARD_PROFILE_APPLIES);
    assert_eq!(guard_profile["passed"], false);
    assert!(
        guard_profile["detail"]
            .as_str()
            .expect("failure detail")
            .contains("sandbox_apply"),
        "{guard_profile}"
    );
    for id in check::REQUIRES_APPLIED_SANDBOX {
        assert_eq!(result(id)["passed"], false, "{id}");
    }
    assert_eq!(checks.len(), ALL_CHECKS.len());
}
