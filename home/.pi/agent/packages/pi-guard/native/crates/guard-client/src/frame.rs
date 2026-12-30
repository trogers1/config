//! D25 framing: a u32 big-endian body length, then that many bytes of UTF-8
//! JSON, at most [`MAX_FRAME_BYTES`]. Every read and write belongs to one
//! [`Deadline`], so a peer that sends or drains a byte at a time still runs
//! out of time.

use crate::error::{ClientError, Direction};
use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

/// The largest body a frame may declare: 1 MiB.
pub const MAX_FRAME_BYTES: usize = 1024 * 1024;
const HEADER_BYTES: usize = 4;

/// The end of one exchange (the handshake, or one request and its reply).
#[derive(Debug, Clone, Copy)]
pub(crate) struct Deadline {
    end: Instant,
    pub during: &'static str,
}

impl Deadline {
    pub fn after(timeout: Duration, during: &'static str) -> Deadline {
        Deadline {
            end: Instant::now() + timeout,
            during,
        }
    }

    /// The same end, for the next stage of one exchange: a failure is
    /// reported as `during` it, but the stages share one timeout.
    pub fn during(self, during: &'static str) -> Deadline {
        Deadline { during, ..self }
    }

    /// The time left, or a timeout error when none is.
    pub fn remaining(&self) -> Result<Duration, ClientError> {
        self.end
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .ok_or(ClientError::Timeout {
                during: self.during,
            })
    }

    /// The result of setting a socket timeout. macOS refuses the call with
    /// `EINVAL` once the peer has shut the connection down, which is exactly
    /// when a daemon has sent an `error` frame and closed. That is not a
    /// failure: the next read returns what the daemon sent before closing, or
    /// end of stream, at once, so no timeout is needed. Only an error from the
    /// OS is that; an `InvalidInput` made by the standard library (a zero
    /// timeout) is a bug in this client and fails.
    fn limit(&self, result: io::Result<()>, partial_frame: bool) -> Result<(), ClientError> {
        match result {
            Err(error)
                if error.kind() == io::ErrorKind::InvalidInput
                    && error.raw_os_error().is_some() =>
            {
                Ok(())
            }
            other => other.map_err(|error| self.io_error(error, partial_frame)),
        }
    }

    fn io_error(&self, error: io::Error, partial_frame: bool) -> ClientError {
        match error.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => ClientError::Timeout {
                during: self.during,
            },
            io::ErrorKind::UnexpectedEof
            | io::ErrorKind::BrokenPipe
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted => ClientError::Closed {
                during: self.during,
                partial_frame,
            },
            _ => ClientError::Io {
                during: self.during,
                message: error.to_string(),
            },
        }
    }
}

/// Send one frame. A body over the cap is refused before anything is sent.
pub(crate) fn write_frame(
    stream: &mut UnixStream,
    body: &[u8],
    deadline: &Deadline,
) -> Result<(), ClientError> {
    if body.len() > MAX_FRAME_BYTES {
        return Err(ClientError::FrameTooLarge {
            length: body.len(),
            direction: Direction::Sent,
        });
    }
    let length = u32::try_from(body.len()).expect("the cap fits in a u32");
    let mut frame = Vec::with_capacity(HEADER_BYTES + body.len());
    frame.extend_from_slice(&length.to_be_bytes());
    frame.extend_from_slice(body);
    let mut written = 0;
    while written < frame.len() {
        deadline.limit(stream.set_write_timeout(Some(deadline.remaining()?)), false)?;
        match stream.write(&frame[written..]) {
            Ok(0) => {
                return Err(ClientError::Closed {
                    during: deadline.during,
                    partial_frame: false,
                });
            }
            Ok(count) => written += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(deadline.io_error(error, false)),
        }
    }
    Ok(())
}

/// Read one whole frame body. A declared length over the cap is refused
/// before any of the body is read or allocated.
pub(crate) fn read_frame(
    stream: &mut UnixStream,
    deadline: &Deadline,
) -> Result<Vec<u8>, ClientError> {
    let mut header = [0u8; HEADER_BYTES];
    fill(stream, &mut header, deadline, false)?;
    let length = u32::from_be_bytes(header) as usize;
    if length > MAX_FRAME_BYTES {
        return Err(ClientError::FrameTooLarge {
            length,
            direction: Direction::Received,
        });
    }
    let mut body = vec![0u8; length];
    fill(stream, &mut body, deadline, true)?;
    Ok(body)
}

/// Fill `buffer` exactly. End of stream before the first byte of a header is
/// a close between frames; anywhere else it is a partial frame.
fn fill(
    stream: &mut UnixStream,
    buffer: &mut [u8],
    deadline: &Deadline,
    after_header: bool,
) -> Result<(), ClientError> {
    let mut filled = 0;
    while filled < buffer.len() {
        deadline.limit(stream.set_read_timeout(Some(deadline.remaining()?)), false)?;
        match stream.read(&mut buffer[filled..]) {
            Ok(0) => {
                return Err(ClientError::Closed {
                    during: deadline.during,
                    partial_frame: after_header || filled > 0,
                });
            }
            Ok(count) => filled += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(deadline.io_error(error, after_header || filled > 0)),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // The EINVAL swallow and the shared deadline are decisions inside the
    // framing that no scripted daemon can reach: macOS reports EINVAL only
    // after a peer shutdown, and a slow connect cannot be scripted.

    /// `EINVAL`, the same value on every Unix this client runs on.
    const EINVAL: i32 = 22;
    const STAGE: &str = "a stage";

    #[test]
    fn only_an_os_invalid_input_is_swallowed() {
        let deadline = Deadline::after(Duration::from_secs(1), STAGE);

        let from_the_os = io::Error::from_raw_os_error(EINVAL);
        assert_eq!(from_the_os.kind(), io::ErrorKind::InvalidInput);
        assert!(deadline.limit(Err(from_the_os), false).is_ok());

        let from_std = io::Error::new(io::ErrorKind::InvalidInput, "a zero timeout");
        assert!(matches!(
            deadline.limit(Err(from_std), false),
            Err(ClientError::Io { .. })
        ));
    }

    #[test]
    fn a_later_stage_keeps_the_end_of_the_deadline() {
        let timeout = Duration::from_secs(60);
        let spent = Duration::from_millis(50);
        let first = Deadline::after(timeout, STAGE);
        std::thread::sleep(spent);

        let next = first.during("the next stage");

        assert_eq!(next.during, "the next stage");
        assert!(next.remaining().expect("time is left") <= timeout - spent);
    }
}
