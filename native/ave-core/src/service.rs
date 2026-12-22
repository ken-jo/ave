use crate::{corp_ca, directory, executable_acl, facts, frame, queries, system};
use std::cell::RefCell;
use std::io::{self, BufRead, Read, Write};

const MAX_REQUEST: usize = 3 * 1024 * 1024;
const CHUNK: usize = 32 * 1024;

fn invalid() -> io::Error {
    io::Error::other("Invalid helper request")
}

pub fn send(key: &[u8; 32], body: &str) -> io::Result<()> {
    let mut output = io::stdout().lock();
    output.write_all(frame(key, body)?.as_bytes())?;
    output.flush()
}

fn line(limit: usize) -> io::Result<String> {
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(limit as u64 + 1)
        .read_until(b'\n', &mut bytes)?;
    if bytes.len() > limit || bytes.last() != Some(&b'\n') || !bytes.is_ascii() {
        return Err(invalid());
    }
    String::from_utf8(bytes).map_err(|_| invalid())
}

fn equal(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0u8, |d, (a, b)| d | (a ^ b))
            == 0
}

// Only a canonical, authenticated frame at the next id can reach the operand decoder.
fn decode(key: &[u8; 32], id: u64, seq: u64, method: &str, text: &str) -> io::Result<Vec<u8>> {
    let prefix = format!(
        r#"{{"jsonrpc":"2.0","id":{id},"method":"helper/{method}","params":{{"seq":{seq},"data":""#
    );
    let (hex, _) = text
        .strip_prefix(&prefix)
        .and_then(|s| s.split_once('"'))
        .ok_or_else(invalid)?;
    if !hex.len().is_multiple_of(2)
        || !hex.bytes().all(|c| c.is_ascii_hexdigit())
        || !equal(text, &frame(key, &format!("{prefix}{hex}\"}}}}"))?)
    {
        return Err(invalid());
    }
    hex.as_bytes()
        .chunks_exact(2)
        .map(|b| u8::from_str_radix(std::str::from_utf8(b).unwrap(), 16).map_err(|_| invalid()))
        .collect()
}

struct Request {
    key: [u8; 32],
    id: u64,
    seq: u64,
    failed: bool,
}

// The dispatcher is serial. An operation owns its exchange through the terminal receipt,
// including any admission callbacks made while directory handles are live.
thread_local! { static ACTIVE: RefCell<Option<Request>> = const { RefCell::new(None) }; }

fn exchange<T>(f: impl FnOnce(&mut Request) -> io::Result<T>) -> Result<T, u32> {
    ACTIVE.with_borrow_mut(|slot| {
        let request = slot.as_mut().filter(|r| !r.failed).ok_or(109u32)?;
        f(request).map_err(|_| {
            request.failed = true;
            109
        })
    })
}

impl Request {
    fn reply(&mut self, kind: &str, bytes: &[u8]) -> io::Result<()> {
        const HEX: &[u8] = b"0123456789abcdef";
        let mut data = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            data.push(HEX[(byte >> 4) as usize] as char);
            data.push(HEX[(byte & 15) as usize] as char);
        }
        self.seq += 1;
        send(
            &self.key,
            &format!(
                r#"{{"jsonrpc":"2.0","id":{},"result":{{"seq":{},"kind":"{kind}","data":"{data}"}}}}"#,
                self.id, self.seq
            ),
        )
    }

    fn ask(&mut self, kind: &str, size: u8) -> io::Result<Vec<u8>> {
        self.reply(kind, &[size])?;
        decode(&self.key, self.id, self.seq, "continue", &line(256)?)
    }
}

pub fn read_command(bytes: &mut [u8]) -> Result<(), u32> {
    let reply = exchange(|r| r.ask("input", bytes.len() as u8))?;
    if reply.len() != bytes.len() {
        return Err(109);
    }
    bytes.copy_from_slice(&reply);
    Ok(())
}

pub fn stop_requested() -> bool {
    !matches!(exchange(|r|r.ask("poll",1)),Ok(v) if v==[1])
}

pub fn publish_bytes(bytes: &[u8]) -> Result<(), u32> {
    exchange(|r| bytes.chunks(CHUNK).try_for_each(|b| r.reply("out", b)))
}

pub fn emit(text: &str) -> Result<(), u32> {
    publish_bytes(format!("{text}\r\n").as_bytes())
}

pub fn diagnose(text: &str) {
    let _ = exchange(|r| r.reply("err", format!("{text}\r\n").as_bytes()));
}

fn dispatch(bytes: &[u8], root: &mut facts::HomeRoot) -> io::Result<u8> {
    let (len, body) = bytes.split_first_chunk::<4>().ok_or_else(invalid)?;
    let size = u32::from_le_bytes(*len) as usize;
    if !size.is_multiple_of(2) || size > 65534 {
        return Err(invalid());
    }
    let (args, mut input) = body.split_at_checked(size).ok_or_else(invalid)?;
    let wide: Vec<_> = args
        .chunks_exact(2)
        .map(|v| u16::from_le_bytes([v[0], v[1]]))
        .collect();
    let args: Vec<_> = wide.split(|v| *v == 0).map(<[u16]>::to_vec).collect();
    let (verb, rest) = args.split_first().ok_or_else(invalid)?;
    let mode = String::from_utf16(verb).map_err(|_| invalid())?;
    let framed = mode == "--dacl" && rest.iter().any(|v| system::eq(v, "--stdin"));
    if !input.is_empty() && !framed && mode != "--corp-ca-v1" {
        return Err(invalid());
    }
    // This allowlist is independent of the standalone executable dispatcher. Never
    // accept an arbitrary executable, command line, policy server or fixture role.
    Ok(match mode.as_str() {
        "--home-root" => root.request(rest),
        "--pin" | "--dacl" => facts::request(rest, mode == "--dacl", &mut input),
        "--deny-acls" => facts::deny(rest),
        "--system-directory" if rest.is_empty() => queries::print_system(),
        "--documents-directory" if rest.is_empty() => queries::print_documents(),
        "--oem-code-page" if rest.is_empty() => {
            publish_bytes(format!("{}\n", unsafe { system::GetOEMCP() }).as_bytes())
                .map_err(|_| invalid())?;
            0
        }
        "--descriptor" | "--package" if rest.len() == 1 => {
            let reply = executable_acl::query(&mode[2..], &rest[0]).ok_or_else(invalid)?;
            emit(&reply).map_err(|_| invalid())?;
            0
        }
        "--corp-ca-v1" if rest.is_empty() => match corp_ca::lookup(input) {
            Ok((bytes, receipt)) => {
                publish_bytes(&bytes).map_err(|_| invalid())?;
                exchange(|r| r.reply("err", receipt.as_bytes())).map_err(|_| invalid())?;
                0
            }
            Err(code) => code,
        },
        "--dir-rename"
        | "--dir-copy"
        | "--dir-remove"
        | "--dir-stamp"
        | "--dir-sweep"
        | "--dir-capture-stat"
        | "--dir-capture-hold"
        | "--dir-capture-list"
        | "--dir-capture-read"
        | "--dir-list-records"
        | "--dir-read"
        | "--dir-write-record"
        | "--dir-sweep-record"
        | "--dir-remove-record"
        | "--dir-remove-id"
        | "--dir-restore"
        | "--dir-restore-target" => directory::run(&mode, rest),
        _ if rest.is_empty() && matches!(verb.as_slice(), [65..=90 | 97..=122, 58]) => {
            queries::print_mapping(verb)
        }
        _ => return Err(invalid()),
    })
}

pub fn run(key: [u8; 32]) -> io::Result<()> {
    let mut root = facts::HomeRoot::default();
    for id in 2u64.. {
        let text = line(MAX_REQUEST)?;
        let numbered = |s: &str| s.replacen("\"id\":2", &format!("\"id\":{id}"), 1);
        if equal(&text, &frame(&key, &numbered(crate::SHUTDOWN))?) {
            return send(&key, &numbered(crate::STOPPED));
        }
        let bytes = decode(&key, id, 0, "run", &text)?;
        ACTIVE.set(Some(Request {
            key,
            id,
            seq: 0,
            failed: false,
        }));
        let status = dispatch(&bytes, &mut root)?;
        exchange(|r| r.reply("exit", &[status])).map_err(|_| invalid())?;
        ACTIVE.set(None);
    }
    Err(invalid())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_each_request_to_key_sequence_method_and_payload() {
        let key = [5; 32];
        let body =
            r#"{"jsonrpc":"2.0","id":3,"method":"helper/run","params":{"seq":0,"data":"ab"}}"#;
        let text = frame(&key, body).unwrap();
        assert_eq!(decode(&key, 3, 0, "run", &text).unwrap(), [171]);
        assert!(decode(&[3; 32], 3, 0, "run", &text).is_err());
        assert!(decode(&key, 4, 0, "run", &text).is_err());
        assert!(decode(&key, 3, 1, "continue", &text).is_err());
        assert!(decode(&key, 3, 0, "run", &text.replace("ab", "aa")).is_err());
    }

    #[test]
    fn refuses_non_service_roles() {
        for mode in [
            "--hold",
            "--mxc-policy",
            "--protect-home-v1",
            "--dir-unrecognized",
        ] {
            let bytes: Vec<_> = mode.encode_utf16().flat_map(u16::to_le_bytes).collect();
            assert!(
                dispatch(
                    &[&(bytes.len() as u32).to_le_bytes()[..], &bytes].concat(),
                    &mut facts::HomeRoot::default()
                )
                .is_err()
            );
        }
    }
}
