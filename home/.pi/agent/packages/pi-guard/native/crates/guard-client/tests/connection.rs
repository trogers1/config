//! The client against a scripted daemon (see `common`): what it sends, what
//! it accepts, and the stable code of every way an exchange can fail.

mod common;

use common::*;
use guard_client::{
    ClientError, ClientInfo, ConnectionErrorCode, Direction, MAX_FRAME_BYTES,
    MAX_SOFTWARE_FIELD_LENGTH, PROTOCOL_VERSION, ResponseErrorCode,
};
use serde_json::{Value, json};
use std::io::Write;
use std::time::Duration;

const METHOD: &str = "exec.redeem";

fn params() -> Value {
    json!({ "ticket": "0".repeat(64) })
}

/// Connect to `daemon`, send one request, and return the failure of either.
fn exchange<Outcome: Send + 'static>(
    daemon: &FakeDaemon<Outcome>,
    timeout: Duration,
) -> Result<Box<serde_json::value::RawValue>, ClientError> {
    connect(&daemon.socket, timeout)?.request(METHOD, &params())
}

fn failure_code(result: Result<impl std::fmt::Debug, ClientError>) -> &'static str {
    result.expect_err("the exchange must fail").code()
}

#[test]
fn a_request_gets_its_result_and_the_welcome_is_kept() {
    let daemon = FakeDaemon::start(|mut stream| {
        let hello = accept_hello(&mut stream);
        let request = receive(&mut stream);
        send_json(&mut stream, &response(0, json!({ "answer": 42 })));
        (hello, request)
    });

    let mut connection = connect(&daemon.socket, TIMEOUT).expect("connect");
    assert_eq!(connection.epoch(), EPOCH);
    assert_eq!(connection.daemon().version, DAEMON_VERSION);
    let result = connection.request(METHOD, &params()).expect("request");
    assert_eq!(
        serde_json::from_str::<Value>(result.get()).expect("JSON"),
        json!({ "answer": 42 })
    );

    let (hello, request) = daemon.finish();
    assert_eq!(
        hello,
        json!({
            "type": "hello",
            "protocol": PROTOCOL_VERSION,
            "role": "exec",
            "client": { "name": TEST_CLIENT_NAME, "version": TEST_CLIENT_VERSION },
        })
    );
    assert_eq!(
        request,
        json!({ "type": "request", "requestId": 0, "method": METHOD, "params": params() })
    );
}

#[test]
fn each_request_gets_the_next_request_id() {
    let daemon = FakeDaemon::start(|mut stream| {
        accept_hello(&mut stream);
        let first = receive(&mut stream);
        send_json(&mut stream, &response(0, json!({})));
        let second = receive(&mut stream);
        send_json(&mut stream, &response(1, json!({})));
        (first["requestId"].clone(), second["requestId"].clone())
    });

    let mut connection = connect(&daemon.socket, TIMEOUT).expect("connect");
    connection.request(METHOD, &params()).expect("first");
    connection.request(METHOD, &params()).expect("second");

    assert_eq!(daemon.finish(), (json!(0), json!(1)));
}

#[test]
fn a_daemon_that_answers_a_byte_at_a_time_is_understood() {
    let daemon = FakeDaemon::start(|mut stream| {
        let drip = |stream: &mut std::os::unix::net::UnixStream, body: &Value| {
            let text = body.to_string();
            let mut frame = (text.len() as u32).to_be_bytes().to_vec();
            frame.extend_from_slice(text.as_bytes());
            for byte in frame {
                stream.write_all(&[byte]).expect("write a byte");
                std::thread::sleep(Duration::from_micros(200));
            }
        };
        receive(&mut stream);
        drip(&mut stream, &welcome());
        receive(&mut stream);
        drip(&mut stream, &response(0, json!({ "answer": 1 })));
    });

    exchange(&daemon, TIMEOUT).expect("the exchange succeeds");
    daemon.finish();
}

#[test]
fn a_frame_of_exactly_the_cap_is_accepted() {
    let daemon = FakeDaemon::start(|mut stream| {
        accept_hello(&mut stream);
        receive(&mut stream);
        send(&mut stream, &largest_response_body());
    });

    let result = exchange(&daemon, TIMEOUT).expect("the largest response is accepted");
    assert!(result.get().len() > MAX_FRAME_BYTES - 100);
    daemon.finish();
}

#[test]
fn a_declared_length_over_the_cap_is_refused_before_the_body() {
    let daemon = FakeDaemon::start(|mut stream| {
        receive(&mut stream);
        // Only the header: the client must not wait for the body.
        stream
            .write_all(&((MAX_FRAME_BYTES as u32) + 1).to_be_bytes())
            .expect("write the header");
        std::thread::sleep(TIMEOUT);
    });

    let started = std::time::Instant::now();
    let error = connect(&daemon.socket, TIMEOUT).expect_err("refused");
    assert!(matches!(
        error,
        ClientError::FrameTooLarge {
            length,
            direction: Direction::Received,
        } if length == MAX_FRAME_BYTES + 1
    ));
    assert_eq!(error.code(), "frame_too_large");
    assert!(
        started.elapsed() < TIMEOUT,
        "the client waited for the body"
    );
}

#[test]
fn an_oversized_request_is_refused_before_anything_is_sent() {
    let daemon = FakeDaemon::start(|mut stream| {
        accept_hello(&mut stream);
        receive_bytes(&mut stream)
    });

    let mut connection = connect(&daemon.socket, TIMEOUT).expect("connect");
    let error = connection
        .request(METHOD, &json!({ "ticket": "x".repeat(MAX_FRAME_BYTES) }))
        .expect_err("refused");
    assert!(matches!(
        error,
        ClientError::FrameTooLarge {
            direction: Direction::Sent,
            ..
        }
    ));
    assert_eq!(error.code(), "frame_too_large");
    drop(connection);
    assert_eq!(daemon.finish(), None, "the daemon received a request");
}

#[test]
fn malformed_welcomes_are_invalid_replies() {
    let bodies: Vec<(&str, Vec<u8>)> = vec![
        ("zero-length body", Vec::new()),
        ("invalid UTF-8", vec![0xff, 0xfe, 0xfd]),
        ("invalid JSON", b"{\"type\":".to_vec()),
        ("a JSON array", b"[]".to_vec()),
        ("no type", b"{}".to_vec()),
        (
            "an unknown field",
            welcome_with(|frame| frame["extra"] = json!(1)),
        ),
        (
            "a short epoch",
            welcome_with(|frame| frame["epoch"] = json!("abc")),
        ),
        (
            "an uppercase epoch",
            welcome_with(|frame| frame["epoch"] = json!(EPOCH.to_uppercase())),
        ),
        (
            "an unknown mode",
            welcome_with(|frame| frame["daemon"]["mode"] = json!("production")),
        ),
        (
            "an event",
            json!({ "type": "event", "event": "approver.snapshot" })
                .to_string()
                .into_bytes(),
        ),
        (
            "a response",
            response(0, json!({})).to_string().into_bytes(),
        ),
    ];
    for (label, body) in bodies {
        let daemon = FakeDaemon::start(move |mut stream| {
            receive(&mut stream);
            send(&mut stream, &body);
        });
        let code = failure_code(connect(&daemon.socket, TIMEOUT));
        assert_eq!(code, "daemon_reply_invalid", "{label}");
        daemon.finish();
    }
}

fn welcome_with(change: impl FnOnce(&mut Value)) -> Vec<u8> {
    let mut frame = welcome();
    change(&mut frame);
    frame.to_string().into_bytes()
}

#[test]
fn a_welcome_for_another_protocol_version_is_a_mismatch() {
    let other = PROTOCOL_VERSION + 1;
    let daemon = FakeDaemon::start(move |mut stream| {
        receive(&mut stream);
        send(
            &mut stream,
            &welcome_with(|frame| frame["protocol"] = json!(other)),
        );
    });

    let error = connect(&daemon.socket, TIMEOUT).expect_err("mismatch");
    assert!(matches!(error, ClientError::ProtocolMismatch { found } if found == other));
    assert_eq!(error.code(), "protocol_mismatch");
    daemon.finish();
}

#[test]
fn a_welcome_of_another_major_with_new_fields_is_still_a_mismatch() {
    let other = PROTOCOL_VERSION + 1;
    let daemon = FakeDaemon::start(move |mut stream| {
        receive(&mut stream);
        send(
            &mut stream,
            &welcome_with(|frame| {
                frame["protocol"] = json!(other);
                frame["added_in_the_next_major"] = json!(true);
            }),
        );
    });

    let error = connect(&daemon.socket, TIMEOUT).expect_err("mismatch");
    assert!(matches!(error, ClientError::ProtocolMismatch { found } if found == other));
    daemon.finish();
}

#[test]
fn every_connection_error_frame_surfaces_the_daemons_own_code() {
    for code in ConnectionErrorCode::ALL {
        let daemon = FakeDaemon::start(move |mut stream| {
            receive(&mut stream);
            send_json(&mut stream, &error_frame(code.as_str()));
        });
        let error = connect(&daemon.socket, TIMEOUT).expect_err("rejected");
        assert!(
            matches!(&error, ClientError::Rejected { code: found, message } if *found == code && message == "scripted"),
            "{error:?}"
        );
        assert_eq!(error.code(), code.as_str());
        daemon.finish();
    }
}

#[test]
fn an_error_frame_in_answer_to_a_request_is_a_rejection_with_the_daemons_code() {
    let daemon = FakeDaemon::start(|mut stream| {
        accept_hello(&mut stream);
        receive(&mut stream);
        send_json(
            &mut stream,
            &json!({
                "type": "error",
                "requestId": 0,
                "error": { "code": "duplicate_request_id", "message": "scripted" },
            }),
        );
    });

    assert_eq!(
        failure_code(exchange(&daemon, TIMEOUT)),
        "duplicate_request_id"
    );
    daemon.finish();
}

#[test]
fn every_exec_redeem_failure_code_surfaces_verbatim() {
    for code in ResponseErrorCode::ALL {
        let daemon = FakeDaemon::start(move |mut stream| {
            accept_hello(&mut stream);
            receive(&mut stream);
            send_json(&mut stream, &failure(0, code.as_str()));
        });
        let error = exchange(&daemon, TIMEOUT).expect_err("refused");
        assert!(
            matches!(&error, ClientError::Refused { code: found, .. } if *found == code),
            "{error:?}"
        );
        assert_eq!(error.code(), code.as_str());
        daemon.finish();
    }
}

#[test]
fn replies_the_protocol_does_not_allow_are_invalid() {
    let replies: Vec<(&str, Value)> = vec![
        (
            "a code no exec.redeem failure has",
            failure(0, "ask_not_found"),
        ),
        ("a code of another method", failure(0, "unknown_ask")),
        ("another request's id", response(7, json!({}))),
        (
            "an unknown field",
            json!({ "type": "response", "requestId": 0, "ok": true, "result": {}, "extra": 1 }),
        ),
        (
            "ok without a result",
            json!({ "type": "response", "requestId": 0, "ok": true }),
        ),
        (
            "not ok without an error",
            json!({ "type": "response", "requestId": 0, "ok": false }),
        ),
        (
            "ok with an error",
            json!({
                "type": "response", "requestId": 0, "ok": true, "result": {},
                "error": { "code": "internal_error", "message": "x" },
            }),
        ),
        (
            "a null error",
            json!({ "type": "response", "requestId": 0, "ok": false, "error": null }),
        ),
        (
            "a negative request id",
            json!({ "type": "response", "requestId": -1, "ok": true, "result": {} }),
        ),
        (
            "an event",
            json!({ "type": "event", "event": "approver.snapshot" }),
        ),
        ("a welcome", welcome()),
    ];
    for (label, reply) in replies {
        let daemon = FakeDaemon::start(move |mut stream| {
            accept_hello(&mut stream);
            receive(&mut stream);
            send_json(&mut stream, &reply);
        });
        assert_eq!(
            failure_code(exchange(&daemon, TIMEOUT)),
            "daemon_reply_invalid",
            "{label}"
        );
        daemon.finish();
    }
}

#[test]
fn a_daemon_that_closes_is_reported_by_where_it_closed() {
    // Before the welcome.
    let daemon = FakeDaemon::start(|mut stream| {
        receive(&mut stream);
    });
    let error = connect(&daemon.socket, TIMEOUT).expect_err("closed");
    assert!(matches!(
        error,
        ClientError::Closed {
            partial_frame: false,
            ..
        }
    ));
    assert_eq!(error.code(), "daemon_closed");
    daemon.finish();

    // In the middle of a frame.
    let daemon = FakeDaemon::start(|mut stream| {
        accept_hello(&mut stream);
        receive(&mut stream);
        stream.write_all(&10u32.to_be_bytes()).expect("header");
        stream.write_all(b"{\"ty").expect("part of the body");
    });
    let error = exchange(&daemon, TIMEOUT).expect_err("closed");
    assert!(matches!(
        error,
        ClientError::Closed {
            partial_frame: true,
            ..
        }
    ));
    assert_eq!(error.code(), "daemon_closed");
    daemon.finish();
}

#[test]
fn a_silent_daemon_times_out() {
    let daemon = FakeDaemon::start(|mut stream| {
        receive(&mut stream);
        std::thread::sleep(SHORT_TIMEOUT * 4);
    });
    assert_eq!(
        failure_code(connect(&daemon.socket, SHORT_TIMEOUT)),
        "daemon_timeout"
    );
    daemon.finish();

    let daemon = FakeDaemon::start(|mut stream| {
        accept_hello(&mut stream);
        receive(&mut stream);
        std::thread::sleep(SHORT_TIMEOUT * 4);
    });
    assert_eq!(
        failure_code(exchange(&daemon, SHORT_TIMEOUT)),
        "daemon_timeout"
    );
    daemon.finish();
}

#[test]
fn a_daemon_that_drips_bytes_cannot_outlast_the_deadline() {
    let daemon = FakeDaemon::start(|mut stream| {
        receive(&mut stream);
        let text = welcome().to_string();
        let mut frame = (text.len() as u32).to_be_bytes().to_vec();
        frame.extend_from_slice(text.as_bytes());
        for byte in frame {
            // A byte arrives well inside the deadline, but the frame cannot.
            if stream.write_all(&[byte]).is_err() {
                return;
            }
            std::thread::sleep(SHORT_TIMEOUT / 10);
        }
    });

    let started = std::time::Instant::now();
    assert_eq!(
        failure_code(connect(&daemon.socket, SHORT_TIMEOUT)),
        "daemon_timeout"
    );
    assert!(
        started.elapsed() < SHORT_TIMEOUT * 3,
        "{:?}",
        started.elapsed()
    );
    daemon.finish();
}

#[test]
fn a_missing_socket_is_unreachable() {
    let daemon = FakeDaemon::start(|_stream| ());
    let missing = daemon.socket.with_file_name("missing.sock");
    let error = connect(&missing, TIMEOUT).expect_err("unreachable");
    assert!(matches!(&error, ClientError::Unreachable { socket, .. } if *socket == missing));
    assert_eq!(error.code(), "daemon_unreachable");
    // Let the scripted listener's accept return, so its thread ends.
    connect(&daemon.socket, SHORT_TIMEOUT).expect_err("the script closes at once");
    daemon.finish();
}

#[test]
fn client_info_outside_the_schema_limits_is_refused_before_connecting() {
    for (name, version) in [
        ("", TEST_CLIENT_VERSION),
        (TEST_CLIENT_NAME, ""),
        (
            &"n".repeat(MAX_SOFTWARE_FIELD_LENGTH + 1),
            TEST_CLIENT_VERSION,
        ),
        (TEST_CLIENT_NAME, &"v".repeat(MAX_SOFTWARE_FIELD_LENGTH + 1)),
    ] {
        let error = ClientInfo::new(name, version).expect_err("refused");
        assert_eq!(error.code(), "client_info_invalid", "{name:?} {version:?}");
    }
    ClientInfo::new(
        &"n".repeat(MAX_SOFTWARE_FIELD_LENGTH),
        &"é".repeat(MAX_SOFTWARE_FIELD_LENGTH),
    )
    .expect("the limit counts characters, and the maximum is allowed");
}
