// Rust hook-shim prototype for the latency probe: read the hook payload from
// stdin, send it as one JSON line over the daemon's Unix socket, print the
// one-line reply. Any error, or no reply within the deadline, prints a deny
// and exits 0 (fail closed). The deadline must sit below the host hook
// timeout (D19); 2 s here.
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::time::Duration;

const DEADLINE: Duration = Duration::from_secs(2);

const DENY: &str = r#"{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"guard unavailable"}}"#;

fn run() -> std::io::Result<String> {
    let path = std::env::args().nth(1).ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let mut sock = UnixStream::connect(path)?;
    sock.set_read_timeout(Some(DEADLINE))?;
    sock.set_write_timeout(Some(DEADLINE))?;
    sock.write_all(input.replace('\n', "").as_bytes())?;
    sock.write_all(b"\n")?;
    let mut line = String::new();
    BufReader::new(sock).read_line(&mut line)?;
    if line.is_empty() {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    Ok(line)
}

fn main() {
    match run() {
        Ok(reply) => print!("{reply}"),
        Err(_) => println!("{DENY}"),
    }
}
