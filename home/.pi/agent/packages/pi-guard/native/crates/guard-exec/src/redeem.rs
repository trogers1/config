//! Redeeming a ticket: `exec.redeem` on the daemon's request socket (D32).
//!
//! The socket path comes from the caller (the adapter passes `--socket`):
//! `guard-exec` never reads `HOME` or the password database, and an
//! environment override would be attacker-controlled. The daemon's answer is
//! parsed by the same `ExecSpec::from_json` as every other spec, so a spec
//! the compiler would refuse is refused here, before anything runs. The
//! connection is closed before this returns, so the command never inherits
//! it.

use guard_client::{ClientError, ClientInfo, ConnectRequest, Connection, Role};
use guard_sbpl::{ExecSpec, SpecError};
use serde::Serialize;
use std::fmt;
use std::path::Path;
use std::time::Duration;

/// The method `guard-exec` calls (`request.json`).
const REDEEM_METHOD: &str = "exec.redeem";
const CLIENT_NAME: &str = "guard-exec";
/// For connecting and the handshake together, and then for the redemption.
/// The daemon answers from memory, so a daemon that takes longer is not
/// working, and a command waiting on its spec is not running.
pub const REDEEM_TIMEOUT: Duration = Duration::from_secs(10);

pub struct RedeemInput<'a> {
    pub ticket: &'a str,
    pub socket: &'a Path,
}

#[derive(Serialize)]
struct RedeemParams<'a> {
    ticket: &'a str,
}

#[derive(Debug)]
pub enum RedeemError {
    /// `--socket` is not an absolute path.
    SocketNotAbsolute { socket: String },
    /// Connecting, the handshake, or the request failed; or the daemon refused.
    Client(ClientError),
    /// The daemon answered with a spec that is not a valid `ExecSpec`.
    Spec(SpecError),
}

impl RedeemError {
    pub fn code(&self) -> &'static str {
        match self {
            RedeemError::SocketNotAbsolute { .. } => "socket_path_invalid",
            RedeemError::Client(error) => error.code(),
            RedeemError::Spec(error) => error.code(),
        }
    }
}

impl fmt::Display for RedeemError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RedeemError::SocketNotAbsolute { socket } => {
                write!(f, "the daemon socket path must be absolute, not {socket:?}")
            }
            RedeemError::Client(error) => error.fmt(f),
            RedeemError::Spec(error) => write!(f, "the daemon sent an invalid spec: {error}"),
        }
    }
}

impl std::error::Error for RedeemError {}

impl From<ClientError> for RedeemError {
    fn from(error: ClientError) -> Self {
        RedeemError::Client(error)
    }
}

impl From<SpecError> for RedeemError {
    fn from(error: SpecError) -> Self {
        RedeemError::Spec(error)
    }
}

/// Redeem `ticket` for the spec of the command to run.
pub fn redeem(input: &RedeemInput<'_>) -> Result<ExecSpec, RedeemError> {
    if !input.socket.is_absolute() {
        return Err(RedeemError::SocketNotAbsolute {
            socket: input.socket.display().to_string(),
        });
    }
    let client = ClientInfo::new(CLIENT_NAME, env!("CARGO_PKG_VERSION"))?;
    let mut connection = Connection::connect(ConnectRequest {
        socket: input.socket,
        role: Role::Exec,
        client: &client,
        timeout: REDEEM_TIMEOUT,
    })?;
    let result = connection.request(
        REDEEM_METHOD,
        &RedeemParams {
            ticket: input.ticket,
        },
    )?;
    drop(connection);
    Ok(ExecSpec::from_json(result.get())?)
}
