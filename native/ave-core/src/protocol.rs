//! The lifecycle, session control and Windows query subset of src/core-protocol. Each line is one UTF-8
//! JSON-RPC object. Bound the read even if a peer never supplies the LF.
use crate::session_control::{LocalApiOperation, RemoteTurnOperation, SessionControl};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use std::io::{self, BufRead, ErrorKind::InvalidData, Read, Write};

// Serde structs also accept positional arrays. Every envelope and parameter group
// in the core protocol must be an object, including nested launch facts.
pub(crate) fn object<'de, T: Deserialize<'de>>(text: &'de str) -> io::Result<T> {
    if !text.trim_start().starts_with('{') {
        return Err(InvalidData.into());
    }
    Ok(serde_json::from_str(text)?)
}

fn nested_object<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    de: D,
) -> Result<T, D::Error> {
    let raw = <&RawValue>::deserialize(de)?;
    object(raw.get()).map_err(serde::de::Error::custom)
}

const VERSION: &str = "2";
const LIMIT: usize = 16 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame<'a> {
    jsonrpc: String,
    #[serde(default)]
    id: Id,
    method: String,
    #[serde(borrow)]
    params: &'a RawValue,
}

#[derive(Default, Deserialize, serde::Serialize)]
#[serde(untagged)]
enum Id {
    Text(String),
    Number(i64),
    // The only notification is initialized. An explicit null is invalid.
    #[default]
    #[serde(skip)]
    Missing,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Initialize {
    protocol_version: Value,
    nonce: String,
    deadline_ms: u64,
    epoch: u64,
    #[serde(deserialize_with = "nested_object")]
    host: Host,
    #[serde(deserialize_with = "nested_object")]
    capabilities: Capabilities,
    latched_boot_verdict: Value,
    windows_configuration_root: Option<String>,
    #[serde(default, deserialize_with = "explicit_opt_in")]
    session_control: bool,
}

fn explicit_opt_in<'de, D: serde::Deserializer<'de>>(de: D) -> Result<bool, D::Error> {
    if bool::deserialize(de)? {
        Ok(true)
    } else {
        Err(serde::de::Error::custom(
            "sessionControl must be true when present",
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "Host facts are checked for shape only")]
struct Host {
    user_data_path: String,
    resource_path: String,
    system_locale: String,
    is_packaged: bool,
    exec_path: String,
    app_version: String,
    secret_backend: String,
    single_instance_lock: bool,
    #[serde(deserialize_with = "nested_object")]
    corp_ca: CorpCa,
    launch: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "Host facts are checked for shape only")]
struct CorpCa {
    enabled: bool,
    common_name: String,
    debug_log: bool,
}

#[derive(Deserialize)]
#[allow(
    dead_code,
    reason = "Capabilities are additive, but no callbacks are enabled"
)]
struct Capabilities {
    browser: bool,
    dialogs: bool,
    terminal: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Initialized {
    epoch: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Deadline {
    deadline_ms: u64,
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum WindowsQuery {
    DosDevice { drive: String, deadline_ms: u64 },
    SystemDirectory { deadline_ms: u64 },
    OemCodePage { deadline_ms: u64 },
}

#[cfg(windows)]
fn windows_query(text: &str) -> io::Result<Value> {
    let query: WindowsQuery = object(text)?;
    let (name, drive, deadline) = match &query {
        WindowsQuery::DosDevice { drive, deadline_ms } => {
            if !matches!(drive.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':']) {
                return Err(InvalidData.into());
            }
            ("dosDevice", Some(drive.as_str()), *deadline_ms)
        }
        WindowsQuery::SystemDirectory { deadline_ms } => ("systemDirectory", None, *deadline_ms),
        WindowsQuery::OemCodePage { deadline_ms } => ("oemCodePage", None, *deadline_ms),
    };
    if !(1..=MAX_SAFE_INTEGER).contains(&deadline) {
        return Err(InvalidData.into());
    }
    // Each answer is a new observation under the owning desktop token. Never retain a mapping.
    let result = crate::windows_queries::query(name, drive);
    Ok(json!({"ok": result.is_ok(), "value": result.ok().flatten()}))
}

fn read(input: &mut impl BufRead, buf: &mut Vec<u8>) -> io::Result<()> {
    buf.clear();
    // A large migration frame must not set the idle footprint of a whole session.
    if buf.capacity() > 64 * 1024 {
        *buf = Vec::new();
    }
    input.take((LIMIT + 1) as u64).read_until(b'\n', buf)?;
    if buf.pop() != Some(b'\n') || buf.is_empty() {
        return Err(InvalidData.into());
    }
    Ok(())
}

fn parse(buf: &[u8]) -> io::Result<Frame<'_>> {
    let text = std::str::from_utf8(buf).map_err(|_| InvalidData)?;
    if text.contains(['\r', '\n', '\u{2028}', '\u{2029}']) {
        return Err(InvalidData.into());
    }
    let frame: Frame = object(text)?;
    let valid = match &frame.id {
        Id::Text(s) => !s.is_empty(),
        Id::Number(n) => n.unsigned_abs() <= MAX_SAFE_INTEGER,
        Id::Missing => frame.method == "initialized",
    };
    if frame.jsonrpc != "2.0" || !valid {
        return Err(InvalidData.into());
    }
    Ok(frame)
}

fn encoded(value: &Value) -> io::Result<String> {
    let mut text = serde_json::to_string(value)?;
    // Match the TS encoder, including ids containing escaped separators.
    if text.contains(['\u{2028}', '\u{2029}']) {
        text = text
            .replace('\u{2028}', "\\u2028")
            .replace('\u{2029}', "\\u2029");
    }
    Ok(text)
}

pub(crate) fn send(out: &mut impl Write, value: Value) -> io::Result<()> {
    send_text(out, &encoded(&value)?)
}

fn send_text(out: &mut impl Write, text: &str) -> io::Result<()> {
    if text.len() > LIMIT {
        return Err(InvalidData.into());
    }
    out.write_all(text.as_bytes())?;
    out.write_all(b"\n")?;
    out.flush()
}

fn initialize(frame: Frame<'_>, key: [u8; 32], out: &mut impl Write) -> io::Result<Initialize> {
    if frame.method != "initialize" {
        return Err(InvalidData.into());
    }
    let params: Initialize = object(frame.params.get())?;
    let expected = key.iter().map(|b| format!("{b:02x}")).collect::<String>();
    if params.nonce != expected {
        return Err(InvalidData.into());
    }
    if params.protocol_version != VERSION {
        send(
            out,
            json!({
                "jsonrpc":"2.0", "id":frame.id, "error":{
                    "code":-32000, "message":"Incompatible core protocol version",
                    "data":{"code":"protocol-version-mismatch"}
                }
            }),
        )?;
        return Err(InvalidData.into());
    }
    #[cfg(windows)]
    if params
        .windows_configuration_root
        .as_ref()
        .is_some_and(|root| !crate::windows_configuration::valid_root(root))
    {
        return Err(InvalidData.into());
    }
    #[cfg(not(windows))]
    if params.windows_configuration_root.is_some() {
        return Err(InvalidData.into());
    }
    if params.session_control && cfg!(windows) && params.windows_configuration_root.is_none() {
        return Err(InvalidData.into());
    }
    if !(1..=MAX_SAFE_INTEGER).contains(&params.epoch)
        || !(1..=MAX_SAFE_INTEGER).contains(&params.deadline_ms)
        || params.host.single_instance_lock
        || !matches!(params.host.launch.as_str(), "interactive" | "headless")
        || !matches!(params.capabilities.terminal.as_str(), "main" | "core")
        || !params.latched_boot_verdict.is_null()
    {
        return Err(InvalidData.into());
    }
    let mut capabilities = json!({"lifecycle": true, "windowsQuery": cfg!(windows)});
    if params.session_control {
        capabilities["sessionControl"] = json!(true);
        capabilities["sessionPolicy"] = json!(true);
    }
    if params.windows_configuration_root.is_some() {
        capabilities["windowsConfiguration"] = json!(true);
        capabilities["windowsProfile"] = json!(true);
        capabilities["windowsTurn"] = json!(true);
        capabilities["windowsLocalApi"] = json!(true);
        capabilities["windowsRemoteTurn"] = json!(true);
    }
    send(
        out,
        json!({
            "jsonrpc":"2.0", "id":frame.id,
            "result":{
                "protocolVersion":VERSION, "coreVersion":env!("CARGO_PKG_VERSION"),
                "capabilities":capabilities, "instanceLock":"refused:not-requested"
            }
        }),
    )?;
    Ok(params)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TurnRequest {
    session_id: String,
    // Zero asks for admission. Only the returned ticket can settle it.
    ticket: u32,
    deadline_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalApiRequest<'a> {
    operation: &'a str,
    digest: &'a str,
    deadline_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoteTurnRequest<'a> {
    operation: &'a str,
    binding: &'a str,
    ticket: u32,
    deadline_ms: u64,
}

fn request_digest(value: &str, deadline_ms: u64) -> io::Result<&[u8; 64]> {
    let digest: &[u8; 64] = value.as_bytes().try_into().map_err(|_| InvalidData)?;
    if !(1..=0x7fff_ffff).contains(&deadline_ms)
        || !digest
            .iter()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(InvalidData.into());
    }
    Ok(digest)
}

enum SessionMethod {
    Turn,
    RemoteTurn,
    LocalApi,
    Policy,
}

impl SessionMethod {
    fn resolve(method: &str, enabled: bool) -> Option<Self> {
        match method {
            "core/sessionTurn" if enabled => Some(Self::Turn),
            "core/sessionRemoteTurn" if enabled => Some(Self::RemoteTurn),
            "core/sessionLocalApi" if enabled => Some(Self::LocalApi),
            "core/sessionPolicy" if enabled => Some(Self::Policy),
            #[cfg(windows)]
            "core/windowsTurn" => Some(Self::Turn),
            #[cfg(windows)]
            "core/windowsRemoteTurn" => Some(Self::RemoteTurn),
            #[cfg(windows)]
            "core/windowsLocalApi" => Some(Self::LocalApi),
            #[cfg(windows)]
            "core/windowsPolicy" => Some(Self::Policy),
            _ => None,
        }
    }

    fn apply(self, params: &str, control: Option<&mut SessionControl>) -> io::Result<Value> {
        match self {
            Self::Turn => {
                let request: TurnRequest = object(params)?;
                if !(1..=0x7fff_ffff).contains(&request.deadline_ms) {
                    return Err(InvalidData.into());
                }
                let ticket =
                    control.and_then(|owner| owner.turn(request.session_id, request.ticket));
                Ok(json!({"ticket":ticket}))
            }
            Self::RemoteTurn => {
                let request: RemoteTurnRequest<'_> = object(params).map_err(|_| InvalidData)?;
                let operation = match request.operation {
                    "register" => RemoteTurnOperation::Register,
                    "cancel" => RemoteTurnOperation::Cancel,
                    "finish" => RemoteTurnOperation::Finish,
                    _ => return Err(InvalidData.into()),
                };
                let binding = request_digest(request.binding, request.deadline_ms)?;
                let ticket =
                    control.and_then(|owner| owner.remote_turn(operation, binding, request.ticket));
                Ok(json!({"ticket":ticket}))
            }
            Self::Policy => {
                let request: PolicyRequest = object(params)?;
                if control.is_none()
                    || !(1..=0x7fff_ffff).contains(&request.deadline_ms)
                    || request.evidence.len() > 2048
                {
                    return Err(InvalidData.into());
                }
                // A mismatched evidence schema refuses this operation without
                // dropping the lease or unrelated storage transactions.
                let decision = crate::policy::decide(&request.evidence)
                    .unwrap_or_else(|| "invalid-evidence".into());
                Ok(json!({"decision":decision}))
            }
            Self::LocalApi => {
                let request: LocalApiRequest<'_> = object(params).map_err(|_| InvalidData)?;
                let operation = match request.operation {
                    "open" => LocalApiOperation::Open,
                    "check" => LocalApiOperation::Check,
                    "close" => LocalApiOperation::Close,
                    _ => return Err(InvalidData.into()),
                };
                let digest = request_digest(request.digest, request.deadline_ms)?;
                let accepted = control.is_some_and(|owner| owner.local_api(operation, digest));
                Ok(json!({"accepted":accepted}))
            }
        }
    }
}

#[test]
fn policy_rejects_malformed_envelopes_and_preserves_denials() {
    let mut owner = SessionControl::default();
    let mut apply =
        |params: Value| SessionMethod::Policy.apply(&params.to_string(), Some(&mut owner));
    let valid = json!({"evidence":include_str!("../tests/policy-evidence.json"), "deadlineMs":100});
    let input = valid["evidence"].as_str().unwrap();
    for bad in [
        json!({"evidence":input, "deadlineMs":0}),
        json!({"evidence":input, "deadlineMs":2147483648u64}),
        json!({"evidence":input, "deadlineMs":1, "extra":true}),
        json!({"evidence":"한".repeat(683), "deadlineMs":1}),
    ] {
        assert!(apply(bad).is_err());
    }
    let mismatch = json!({"evidence":"{}", "deadlineMs":1});
    assert_eq!(apply(mismatch).unwrap()["decision"], "invalid-evidence");
    let denied = input.replace("\"deny\":false", "\"deny\":true");
    let denied = json!({"evidence":denied, "deadlineMs":1});
    assert_eq!(apply(denied).unwrap()["decision"], "rule-deny");
    assert_eq!(apply(valid).unwrap()["decision"], "reviewer-allow");
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProfileRequest {
    operation: ProfileOperation,
    deadline_ms: u64,
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ProfileOperation {
    Reserve,
    Resume,
    Confirm,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PolicyRequest {
    evidence: String,
    deadline_ms: u64,
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchRequest {
    request: String,
    deadline_ms: u64,
}

pub fn serve(input: impl BufRead, mut out: impl Write, key: [u8; 32]) -> io::Result<()> {
    let receipt = serve_client(input, &mut out, key, || true)?;
    send(&mut out, receipt)
}

pub(crate) fn serve_client(
    input: impl BufRead,
    out: impl Write,
    key: [u8; 32],
    live: impl Fn() -> bool,
) -> io::Result<Value> {
    dispatch(
        input,
        out,
        key,
        live,
        #[cfg(windows)]
        None,
    )
}

#[cfg(windows)]
type ReadOrComplete<R> =
    fn(&mut R, &mut [u8], std::os::windows::io::BorrowedHandle<'_>) -> io::Result<Option<usize>>;

#[cfg(windows)]
struct Fill<F>(F);

#[cfg(windows)]
impl<F: FnMut(&mut [u8]) -> io::Result<usize>> Read for Fill<F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        (self.0)(buf)
    }
}

#[cfg(windows)]
fn read_packet(
    input: &mut impl BufRead,
    buf: &mut Vec<u8>,
    upload: Option<&mut crate::windows_configuration::Configuration>,
) -> io::Result<bool> {
    // Binary parts are ordered on the authenticated owner's private pipe.
    // They cannot grant or publish. The seal checks live admission again.
    if let Some(config) = upload
        && input.fill_buf()?.first() == Some(&0)
    {
        input.consume(1);
        config.receive_part(input)?;
        return Ok(false);
    }
    read(input, buf)?;
    Ok(true)
}

pub(crate) fn dispatch<R: BufRead>(
    mut input: R,
    mut out: impl Write,
    key: [u8; 32],
    live: impl Fn() -> bool,
    #[cfg(windows)] read_or_complete: Option<ReadOrComplete<R>>,
) -> io::Result<Value> {
    let mut buf = Vec::new();
    read(&mut input, &mut buf)?;
    let init = initialize(parse(&buf)?, key, &mut out)?;
    let epoch = init.epoch;
    #[cfg(not(windows))]
    let mut control = init.session_control.then(SessionControl::default);
    #[cfg(windows)]
    let units = init
        .windows_configuration_root
        .as_deref()
        .unwrap_or_default()
        .as_bytes()
        .chunks_exact(4)
        .map(|b| {
            u16::from_str_radix(std::str::from_utf8(b).map_err(|_| InvalidData)?, 16)
                .map(u16::swap_bytes)
                .map_err(|_| InvalidData)
        })
        .collect::<Result<Vec<_>, _>>()?;
    #[cfg(windows)]
    let mut profile: Option<crate::windows_profile::Owner<'_>> = None;
    #[cfg(windows)]
    let mut attached = false;
    // Drop the pending transaction (and join its actor) before releasing
    // this client's exclusive reservation, even on a broken transport.
    #[cfg(windows)]
    let mut config = crate::windows_configuration::Configuration::default();
    #[cfg(windows)]
    let mut index = crate::session_search::IndexWriter::default();
    #[cfg(windows)]
    if read_or_complete.is_some() {
        index.enable_deferred_comparisons();
    }
    #[cfg(windows)]
    let mut pending: Option<Id> = None;
    #[cfg(windows)]
    let mut ahead = std::collections::VecDeque::new();
    buf.fill(0);
    read(&mut input, &mut buf)?;
    let frame = parse(&buf)?;
    if frame.method != "initialized"
        || !matches!(frame.id, Id::Missing)
        || object::<Initialized>(frame.params.get())?.epoch != epoch
    {
        return Err(InvalidData.into());
    }
    send(
        &mut out,
        json!({
            "jsonrpc":"2.0", "method":"core/ready",
            "params":{"services":"ready","bootStatus":{"lifecycleOnly":!cfg!(windows) && !init.session_control}}
        }),
    )?;

    loop {
        #[cfg(windows)]
        let json = if pending.is_some() {
            use std::os::windows::io::AsHandle;
            let wait = read_or_complete.ok_or(InvalidData)?;
            // Wait on every refill, including in the middle of a JSON or
            // binary frame. A stalled sender cannot hold up a finished probe.
            let mut respond = |index: &mut crate::session_search::IndexWriter,
                               id: &Id|
             -> io::Result<()> {
                let (response, _pin) = index.checked_reply(&units);
                if !live() || !attached || !profile.as_ref().is_some_and(|owner| owner.valid()) {
                    return Err(InvalidData.into());
                }
                send(
                    &mut out,
                    json!({"jsonrpc":"2.0","id":id,"result":{"response":response}}),
                )
            };
            if index.comparison().ok_or(InvalidData)?.is_finished() {
                respond(&mut index, pending.as_ref().ok_or(InvalidData)?)?;
                pending = None;
                continue;
            }
            let fill = Fill(|bytes: &mut [u8]| {
                if let Some(id) = pending.as_ref() {
                    let worker = index.comparison().ok_or(InvalidData)?;
                    if !worker.is_finished()
                        && let Some(n) = wait(&mut input, bytes, worker.as_handle())?
                    {
                        return Ok(n);
                    }
                    respond(&mut index, id)?;
                    pending = None;
                }
                input.read(bytes)
            });
            let mut reader = io::BufReader::new(fill);
            let is_json = read_packet(
                &mut (&mut ahead).chain(&mut reader),
                &mut buf,
                attached.then_some(&mut config),
            )?;
            ahead.extend(reader.buffer());
            is_json
        } else {
            read_packet(
                &mut (&mut ahead).chain(input.by_ref()),
                &mut buf,
                attached.then_some(&mut config),
            )?
        };
        #[cfg(windows)]
        if !json {
            continue;
        }
        #[cfg(not(windows))]
        read(&mut input, &mut buf)?;
        let frame = parse(&buf)?;
        if !live() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        #[cfg(windows)]
        if frame.method == "core/windowsQuery" {
            let result = windows_query(frame.params.get())?;
            send(
                &mut out,
                json!({"jsonrpc":"2.0","id":frame.id,"result":result}),
            )?;
            continue;
        }
        if let Some(method) = SessionMethod::resolve(&frame.method, init.session_control) {
            #[cfg(windows)]
            let active = profile
                .as_mut()
                .filter(|_| attached)
                .and_then(|owner| owner.control());
            #[cfg(not(windows))]
            let active = control.as_mut();
            let result = method.apply(frame.params.get(), active)?;
            send(
                &mut out,
                json!({"jsonrpc":"2.0","id":frame.id,"result":result}),
            )?;
            continue;
        }
        #[cfg(windows)]
        if frame.method == "core/windowsProfile" {
            let request: ProfileRequest = object(frame.params.get())?;
            let root = init
                .windows_configuration_root
                .as_deref()
                .ok_or(InvalidData)?;
            if !(1..=0x7fff_ffff).contains(&request.deadline_ms) {
                return Err(InvalidData.into());
            }
            let status = match request.operation {
                ProfileOperation::Reserve | ProfileOperation::Resume if profile.is_none() => {
                    let resume = matches!(request.operation, ProfileOperation::Resume);
                    profile = crate::windows_profile::Owner::acquire(root, &units, resume);
                    if profile.is_some() {
                        "reserved"
                    } else {
                        "refused"
                    }
                }
                ProfileOperation::Confirm
                    if !attached && profile.as_ref().is_some_and(|p| p.valid()) =>
                {
                    attached = true;
                    "held"
                }
                _ => "refused",
            };
            send(
                &mut out,
                json!({"jsonrpc":"2.0","id":frame.id,"result":{"status":status}}),
            )?;
            continue;
        }
        #[cfg(windows)]
        if matches!(
            frame.method.as_str(),
            "core/windowsSessionSearch" | "core/windowsSessionIndex"
        ) {
            let write = frame.method == "core/windowsSessionIndex";
            let max_input = if write { 3 * 1024 * 1024 } else { 65536 };
            use std::os::windows::ffi::OsStringExt;
            let search: SearchRequest = object(frame.params.get())?;
            let owner = profile
                .as_ref()
                .filter(|p| attached && p.valid())
                .ok_or(InvalidData)?;
            if !(1..=0x7fff_ffff).contains(&search.deadline_ms)
                || !(1..=max_input).contains(&search.request.len())
            {
                return Err(InvalidData.into());
            }
            let home = std::path::PathBuf::from(std::ffi::OsString::from_wide(&units));
            if write {
                if !live() || !owner.valid() {
                    return Err(InvalidData.into());
                }
                // The host serializes index operations for a profile. Never
                // let a second index command consume an outstanding receipt.
                if pending.is_some() {
                    return Err(InvalidData.into());
                }
                let response = index.handle(&home, &search.request, || live() && owner.valid());
                if index.comparison().is_some() {
                    pending = Some(frame.id);
                    continue;
                }
                if !live() || !owner.valid() || !(1..=64).contains(&response.len()) {
                    return Err(InvalidData.into());
                }
                send(
                    &mut out,
                    json!({"jsonrpc":"2.0","id":frame.id,"result":{"response":response}}),
                )?;
                continue;
            }
            let response = crate::session_search::query(&home, &search.request)
                .filter(|s| !s.is_empty() && s.len() <= 6 * 1024 * 1024)
                .unwrap_or_else(|| "null".to_owned());
            if !live() || !owner.valid() {
                return Err(InvalidData.into());
            }
            let mut reply = json!({"jsonrpc":"2.0","id":frame.id,"result":{"response":response}});
            let text = encoded(&reply)?;
            if text.len() <= LIMIT {
                send_text(&mut out, &text)?;
            } else {
                reply["result"]["response"] = json!("null");
                send(&mut out, reply)?;
            }
            continue;
        }
        #[cfg(windows)]
        if frame.method == "core/windowsConfiguration" {
            let root = init
                .windows_configuration_root
                .as_deref()
                .ok_or(InvalidData)?;
            let result = config.admitted_request(
                root,
                frame.params.get(),
                attached && profile.as_ref().is_some_and(|p| p.valid()),
            )?;
            send(
                &mut out,
                json!({"jsonrpc":"2.0","id":frame.id,"result":result}),
            )?;
            continue;
        }
        let deadline = object::<Deadline>(frame.params.get())?;
        if !(1..=MAX_SAFE_INTEGER).contains(&deadline.deadline_ms) {
            return Err(InvalidData.into());
        }
        match frame.method.as_str() {
            "core/ping" => send(
                &mut out,
                json!({
                    "jsonrpc":"2.0", "id":frame.id, "result":null
                }),
            )?,
            "core/shutdown" => {
                #[cfg(windows)]
                config.cancel()?;
                // Return to the transport first. The profile and its writer
                // must be released before the host sees completion.
                return Ok(json!({
                    "jsonrpc":"2.0", "id":frame.id, "result":{"receipt":{"stopped":true}}
                }));
            }
            _ => return Err(InvalidData.into()),
        }
    }
}
