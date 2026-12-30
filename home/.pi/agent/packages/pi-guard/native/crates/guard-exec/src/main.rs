use guard_exec::{
    EXIT_GUARD_FAILURE, EXIT_SELF_CHECK_FAILED, RedeemInput, RunInput, redeem, run, self_check,
};
use serde_json::json;
use std::path::Path;
use std::process::ExitCode;

const USAGE: &str =
    "usage: guard-exec --self-check | --ticket <ticket> --socket <absolute socket path>";

/// One invocation, parsed from argv. Anything else is a usage error.
enum Invocation {
    SelfCheck,
    /// Redeem a daemon ticket (`exec.redeem`) and run the returned spec.
    Ticket {
        ticket: String,
        socket: String,
    },
    #[cfg(feature = "test-spec-file")]
    SpecFile {
        path: String,
        print_sbpl: bool,
    },
}

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    match parse(&arguments) {
        Some(Invocation::SelfCheck) => run_self_check(),
        Some(Invocation::Ticket { ticket, socket }) => redeem_and_run(&ticket, &socket),
        #[cfg(feature = "test-spec-file")]
        Some(Invocation::SpecFile { path, print_sbpl }) => spec_file::run(&path, print_sbpl),
        None => fail("usage", USAGE),
    }
}

fn parse(arguments: &[String]) -> Option<Invocation> {
    let words: Vec<&str> = arguments.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["--self-check"] => Some(Invocation::SelfCheck),
        ["--ticket", ticket, "--socket", socket] if !ticket.is_empty() && !socket.is_empty() => {
            Some(Invocation::Ticket {
                ticket: ticket.to_string(),
                socket: socket.to_string(),
            })
        }
        #[cfg(feature = "test-spec-file")]
        ["--spec-file", path] => Some(Invocation::SpecFile {
            path: path.to_string(),
            print_sbpl: false,
        }),
        #[cfg(feature = "test-spec-file")]
        ["--spec-file", path, "--print-sbpl"] => Some(Invocation::SpecFile {
            path: path.to_string(),
            print_sbpl: true,
        }),
        _ => None,
    }
}

/// Redeem the ticket, then become the command. Returns only on failure,
/// before any command ran.
fn redeem_and_run(ticket: &str, socket: &str) -> ExitCode {
    let spec = match redeem(&RedeemInput {
        ticket,
        socket: Path::new(socket),
    }) {
        Ok(spec) => spec,
        Err(error) => return fail(error.code(), &error.to_string()),
    };
    match run(&RunInput { spec: &spec }) {
        Ok(never) => match never {},
        Err(error) => fail(error.code(), &error.to_string()),
    }
}

/// The report on stdout either way; exit 0 only when every check passed.
fn run_self_check() -> ExitCode {
    match self_check() {
        Ok(report) if report.ok => {
            println!("{}", json!(report));
            ExitCode::SUCCESS
        }
        Ok(report) => {
            let failed: Vec<&str> = report
                .checks
                .iter()
                .filter(|check| !check.passed)
                .map(|check| check.id)
                .collect();
            println!(
                "{}",
                json!({
                    "ok": false,
                    "error": {
                        "code": "self_check_failed",
                        "message": format!("Seatbelt self-check failed: {}", failed.join(", ")),
                    },
                    "checks": report.checks,
                })
            );
            ExitCode::from(EXIT_SELF_CHECK_FAILED as u8)
        }
        Err(error) => {
            println!(
                "{}",
                json!({ "ok": false, "error": { "code": error.code(), "message": error.to_string() } })
            );
            ExitCode::from(EXIT_SELF_CHECK_FAILED as u8)
        }
    }
}

/// A failure before any command ran: a JSON error on stderr (stdout belongs
/// to the command), exit 125.
fn fail(code: &str, message: &str) -> ExitCode {
    eprintln!(
        "{}",
        json!({ "ok": false, "error": { "code": code, "message": message } })
    );
    ExitCode::from(EXIT_GUARD_FAILURE as u8)
}

#[cfg(feature = "test-spec-file")]
mod spec_file {
    use super::fail;
    use guard_exec::{RunInput, prepare, run as run_spec};
    use guard_sbpl::ExecSpec;
    use std::process::ExitCode;

    pub fn run(path: &str, print_sbpl: bool) -> ExitCode {
        let json = match std::fs::read_to_string(path) {
            Ok(json) => json,
            Err(error) => return fail("spec_file_unreadable", &format!("{path}: {error}")),
        };
        let spec = match ExecSpec::from_json(&json) {
            Ok(spec) => spec,
            Err(error) => return fail(error.code(), &error.to_string()),
        };
        let input = RunInput { spec: &spec };
        if print_sbpl {
            return match prepare(&input) {
                Ok(prepared) => {
                    print!("{}", prepared.profile);
                    ExitCode::SUCCESS
                }
                Err(error) => fail(error.code(), &error.to_string()),
            };
        }
        match run_spec(&input) {
            Ok(never) => match never {},
            Err(error) => fail(error.code(), &error.to_string()),
        }
    }
}
