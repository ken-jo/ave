#![deny(clippy::disallowed_methods)]

#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
mod service;

#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/corp_ca.rs"]
mod corp_ca;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/directory/mod.rs"]
mod directory;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/executable_acl.rs"]
mod executable_acl;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/facts.rs"]
mod facts;
#[cfg(all(windows, test))]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/faults.rs"]
mod faults;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/pin.rs"]
mod pin;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/queries.rs"]
mod queries;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/security.rs"]
mod security;
#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../../windows-path-kind/src/windows.rs"]
mod system;

// Share the handle walkers and their decision points. Only the transport varies.
#[cfg(windows)]
mod windows {
    pub use crate::service::{diagnose, emit, publish_bytes, read_command, stop_requested};
    pub use crate::system::*;
}

use std::io::{self, BufRead, Read};
use std::process::ExitCode;

const INITIALIZE: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"capabilities":{}}}"#;

#[cfg(unix)]
const READY: &str = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"capabilities":{}}}"#;
const SHUTDOWN: &str = r#"{"jsonrpc":"2.0","id":2,"method":"core/shutdown","params":{}}"#;
const STOPPED: &str = r#"{"jsonrpc":"2.0","id":2,"result":{"receipt":{"drained":true}}}"#;

fn frame(key: &[u8; 32], body: &str) -> io::Result<String> {
    use std::fmt::Write;
    let tag = platform::authenticate(key, body.as_bytes())?;
    let mut output = String::from(&body[..body.len() - 2]);
    if !output.ends_with('{') {
        output.push(',');
    }
    output.push_str("\"auth\":\"");
    for byte in tag {
        write!(output, "{byte:02x}").unwrap();
    }
    output.push_str("\"}}\n");
    Ok(output)
}

// The two fixed requests have a single canonical encoding. Never buffer an open-ended line.
fn receive(input: impl BufRead, expected: &str) -> io::Result<()> {
    let mut bytes = Vec::new();
    input
        .take(expected.len() as u64 + 1)
        .read_until(b'\n', &mut bytes)?;
    if bytes.len() != expected.len()
        || bytes
            .iter()
            .zip(expected.bytes())
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            != 0
    {
        return Err(io::Error::other("Invalid helper frame or authentication"));
    }
    Ok(())
}

fn serve() -> io::Result<()> {
    #[cfg(windows)]
    platform::require_host_token()?;
    #[cfg(windows)]
    let chain = platform::hold_image()?;
    #[cfg(windows)]
    let ready = {
        let identity = platform::image_identity(&chain)?;
        format!(
            r#"{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"capabilities":{{}},"image":"{identity}","depth":{}}}}}"#,
            chain.len()
        )
    };
    let mut owner = platform::owner_pipe()?;
    #[cfg(unix)]
    let _held_image = platform::hold_image()?;
    let mut key = [0u8; 32];
    owner.read_exact(&mut key)?;
    // Owner death must interrupt even a blocked protocol read or write.
    let monitor = std::thread::Builder::new().spawn(move || {
        let result = owner.read(&mut [0]);
        let eof =
            matches!(result, Ok(0)) || result.is_err_and(|e| e.kind() == io::ErrorKind::BrokenPipe);
        std::process::exit(if eof { 0 } else { 1 });
    })?;
    #[cfg(windows)]
    {
        receive(io::stdin().lock(), &frame(&key, INITIALIZE)?)?;
        service::send(&key, &ready)?;
        service::run(key)?;
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        let mut input = io::stdin().lock();
        for (request, response) in [(INITIALIZE, READY), (SHUTDOWN, STOPPED)] {
            receive(&mut input, &frame(&key, request)?)?;
            let mut output = io::stdout().lock();
            output.write_all(frame(&key, response)?.as_bytes())?;
            output.flush()?;
        }
    }
    // Only the main owner's EOF completes a graceful shutdown.
    monitor
        .join()
        .map_err(|_| io::Error::other("Owner monitor failed"))
}

fn main() -> ExitCode {
    match serve() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Helper daemon unavailable: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_partial_extra_and_unsolicited_requests() {
        for bytes in ["", "abc", "abc!\n", "abd\n"] {
            assert!(receive(bytes.as_bytes(), "abc\n").is_err());
        }
        receive(&b"abc\n"[..], "abc\n").unwrap();
    }

    #[test]
    fn binds_key_version_and_method() {
        let init = frame(&[1; 32], INITIALIZE).unwrap();
        for other in [
            frame(&[2; 32], INITIALIZE),
            frame(&[1; 32], SHUTDOWN),
            frame(&[1; 32], &INITIALIZE.replace("Version\":1", "Version\":2")),
        ] {
            assert!(receive(init.as_bytes(), &other.unwrap()).is_err());
        }
    }
}
