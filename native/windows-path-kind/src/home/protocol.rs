use super::{admission, boundary, handles::*, identity::Identity, recovery::Fault, walk};
use crate::windows::{GetStdHandle, STDOUT, STDOUT_LINE_ENDING, diagnose, input, read, write_all};
use std::{fmt::Write, time::Instant};

const PREFIX: &str = r#"{"version":1,"operation":"protect-home","homeUtf16Le":""#;
const START_FIELD: &str = r#"","staleScanStart":"#;
const MEASURE_FIELD: &str = r#","measure":"#;
const REPLY_PREFIX: &str = r#"{"version":1,"operation":"protect-home","rows":["#;
const ENCLOSED: &str = r#","error":"An enclosing directory was refused""#;
const MAX_REQUEST: usize = 4 * 32767 + 128;
const MAX_REPLY: usize = 4 * 1024 * 1024;
const START_LIMIT: u32 = 1 << 30;
#[cfg(feature = "fixture")]
const FIXTURE_PREFIX: &str = r"\home-transaction-";

struct Request {
    home: Vec<u16>,
    start: u32,
    measure: bool,
}

fn parse(text: &str) -> Option<Request> {
    let (encoded, rest) = text.strip_prefix(PREFIX)?.split_once(START_FIELD)?;
    let (decimal, measure) = rest.split_once(MEASURE_FIELD)?;
    if encoded.is_empty()
        || encoded.len() % 4 != 0
        || encoded.len() / 4 > 32767
        || decimal.is_empty()
        || decimal.len() > 10
        || (decimal.starts_with('0') && decimal.len() != 1)
        || !decimal.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let start = decimal.parse().ok()?;
    if start >= START_LIMIT {
        return None;
    }
    let nibble = |byte| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    };
    let mut home = Vec::with_capacity(encoded.len() / 4);
    for bytes in encoded.as_bytes().chunks_exact(4) {
        let low = nibble(bytes[0])? << 4 | nibble(bytes[1])?;
        let high = nibble(bytes[2])? << 4 | nibble(bytes[3])?;
        let unit = u16::from_le_bytes([low, high]);
        if unit == 0 {
            return None;
        }
        home.push(unit);
    }
    let measure = match measure {
        "true}" => true,
        "false}" => false,
        _ => return None,
    };
    Some(Request {
        home,
        start,
        measure,
    })
}

fn read_request() -> Option<Request> {
    let mut buffer = [0; 8192];
    let mut bytes = Vec::new();
    loop {
        let length = match read(input(), &mut buffer) {
            Ok(length) => length,
            Err(109) => 0, // The other end of the stdin pipe has closed.
            Err(_) => return None,
        };
        if bytes.len() + length > MAX_REQUEST {
            return None;
        }
        if length == 0 {
            return parse(std::str::from_utf8(&bytes).ok()?);
        }
        bytes.extend_from_slice(&buffer[..length]);
    }
}

#[cfg(feature = "fixture")]
fn fault(args: &[Vec<u16>]) -> Option<Fault> {
    let point = match args {
        [] => return Some(Fault::None),
        [option] => option,
        _ => return None,
    };
    [
        ("root-reopen", Fault::RootReopen),
        ("root-write", Fault::RootWrite),
        ("unlanded-root-write", Fault::UnlandedRootWrite),
        ("live-moved", Fault::LiveMoved),
        ("live-created", Fault::LiveCreated),
        ("repair-marked", Fault::RepairMarked),
        ("copy-written", Fault::CopyWritten),
        ("copy-flushed", Fault::CopyFlushed),
        ("notice-marked", Fault::NoticeMarked),
        ("complete-moved", Fault::CompleteMoved),
        ("deleting", Fault::Deleting),
        ("before-reply", Fault::BeforeReply),
        ("repair-budget", Fault::RepairBudget),
        ("stale-budget", Fault::StaleBudget),
    ]
    .into_iter()
    .find_map(|(name, fault)| crate::windows::eq(point, name).then_some(fault))
}

pub(super) fn quote(out: &mut String, text: impl IntoIterator<Item = u16>) {
    out.push('"');
    for unit in text {
        match unit {
            32..=33 | 35..=91 | 93..=126 => out.push(char::from(unit as u8)),
            _ => write!(out, "\\u{unit:04x}").unwrap(),
        }
    }
    out.push('"');
}

struct Reply {
    json: String,
    started: Instant,
    phases: [u128; 5],
}

impl Reply {
    fn new() -> Self {
        Self {
            json: REPLY_PREFIX.into(),
            started: Instant::now(),
            phases: [0; 5],
        }
    }

    fn row(&mut self, path: &[u16]) {
        self.json.push_str(r#"{"path":"#);
        quote(&mut self.json, path.iter().copied());
    }

    fn error(&mut self, error: Error) {
        write!(
            self.json,
            r#","category":"{}","error":"#,
            error.category.text()
        )
        .unwrap();
        quote(&mut self.json, error.to_string().encode_utf16());
        if let Some(step) = error.step {
            write!(self.json, r#","step":"{step}""#).unwrap();
        }
        if let Some(status) = error.status {
            write!(self.json, r#","ntStatus":"0x{:08x}""#, status as u32).unwrap();
        }
        if let Some(win32) = error.win32 {
            write!(self.json, r#","win32":{win32}"#).unwrap();
        }
    }

    fn finish(mut self, measure: bool) -> String {
        self.json.push(']');
        if measure {
            let [root, workspace, inheritance, stale, boundaries] = self.phases;
            write!(
                self.json,
                concat!(
                    r#","timing":{{"aclWorkMs":{},"rootMs":{},"workspaceMs":{},"#,
                    r#""inheritanceMs":{},"staleScanMs":{},"boundariesMs":{}}}"#
                ),
                self.started.elapsed().as_millis(),
                root,
                workspace,
                inheritance,
                stale,
                boundaries
            )
            .unwrap();
        }
        self.json.push('}');
        self.json
    }
}

fn child_path(home: &[u16], name: &str) -> Vec<u16> {
    let mut path = home.to_vec();
    if !matches!(path.last(), Some(47 | 92)) {
        path.push(92);
    }
    path.extend(name.encode_utf16());
    path
}

fn transaction(
    request: Request,
    path: &[u16],
    fixture: &admission::FixtureContainment,
    fault: Fault,
) -> String {
    let mut reply = Reply::new();
    let mut refused = false;
    reply.row(&request.home);
    let start = Instant::now();
    let root = (|| -> Result<_> {
        let user = Identity::current().map_err(Error::system("Token is unverified"))?;
        let creation = Creation::new(&user.sid)?;
        let (home, removed) = admission::open(path, &user, true, fixture, fault)?;
        reply.phases[0] = start.elapsed().as_millis();
        let removed = removed.expect("boot admission classifies the root");
        let workspace;
        if removed == -1 {
            refused = true;
            workspace = "skipped";
        } else {
            let start = Instant::now();
            workspace = walk::workspace(&home, &creation, &user.sid)?;
            reply.phases[1] = start.elapsed().as_millis();
            if removed >= 0 {
                let start = Instant::now();
                let repaired = walk::repair(&home, &creation, &user.sid, fault);
                reply.phases[2] = start.elapsed().as_millis();
                write!(reply.json, r#","inheritance":"{repaired}","repaired":true,"skippedLinks":0,"removedRootAces":{removed}"#).unwrap();
            }
            let start = Instant::now();
            let stale = walk::stale(&home, &creation, &user.sid, request.start, fault);
            reply.phases[3] = start.elapsed().as_millis();
            reply.json.push_str(r#","staleInheritance":"#);
            quote(&mut reply.json, stale);
        }
        let id = admission::identity_key(admission::identity(&home)?);
        write!(
            reply.json,
            r#","rootIdentity":"{id}","workspaceState":"{workspace}""#
        )
        .unwrap();
        if refused {
            reply.json.push_str(r#","rootRefused":true"#);
        }
        Ok((home, creation, user))
    })();
    let root = match root {
        Ok(root) => Some(root),
        Err(error) => {
            refused = true;
            reply.json.truncate(REPLY_PREFIX.len());
            reply.row(&request.home);
            reply.error(error);
            None
        }
    };
    reply.json.push('}');

    let started_boundaries = Instant::now();
    for name in boundary::BOUNDARIES {
        let child = child_path(&request.home, name);
        reply.json.push(',');
        reply.row(&child);
        if refused {
            reply.json.push_str(ENCLOSED);
        } else if let Some((home, creation, user)) = &root {
            let result = admission::parent_matches(home, &child, creation).and_then(|matches| {
                if !matches {
                    return Err("Directory is outside the pinned home".into());
                }
                boundary::transaction(home, name, creation, user, fault)
            });
            match result {
                Ok(outcome) => {
                    if let Some(skipped) = outcome.skipped_links {
                        write!(reply.json, r#","repaired":true,"skippedLinks":{skipped}"#).unwrap();
                    }
                    reply.json.push_str(r#","cleanupWarnings":["#);
                    for (index, warning) in outcome.warnings.into_iter().enumerate() {
                        if index != 0 {
                            reply.json.push(',');
                        }
                        let suffix = warning.error.as_ref().map(|error| format!(": {error}"));
                        quote(
                            &mut reply.json,
                            warning
                                .prefix
                                .encode_utf16()
                                .chain(child_path(&request.home, &warning.name))
                                .chain(suffix.as_deref().unwrap_or_default().encode_utf16()),
                        );
                    }
                    reply.json.push(']');
                }
                Err(error) => {
                    refused = true;
                    reply.error(error);
                }
            }
        }
        reply.json.push('}');
    }
    reply.phases[4] = started_boundaries.elapsed().as_millis();
    // Release the root before the caller performs its independent read-back.
    drop(root);
    reply.finish(request.measure)
}

pub(crate) fn run(args: &[Vec<u16>]) -> u8 {
    #[cfg(feature = "fixture")]
    let selected_fault = fault(args);
    #[cfg(not(feature = "fixture"))]
    let selected_fault = args.is_empty().then_some(Fault::None);
    let Some(fault) = selected_fault else {
        diagnose("Invalid home protection arguments");
        return 2;
    };
    let Some(request) = read_request() else {
        diagnose("Invalid home protection request");
        return 2;
    };
    // Publish the protocol header before dispatching any filesystem work.
    let stdout = unsafe { GetStdHandle(STDOUT) };
    if write_all(stdout, REPLY_PREFIX.as_bytes()).is_err() {
        return 3;
    }
    let path = match admission::full_path(&request.home) {
        Ok(path) => path,
        Err(error) => {
            let mut reply = Reply::new();
            reply.row(&request.home);
            reply.error(error);
            reply.json.push('}');
            for name in boundary::BOUNDARIES {
                reply.json.push(',');
                reply.row(&child_path(&request.home, name));
                reply.json.push_str(ENCLOSED);
                reply.json.push('}');
            }
            return send(stdout, &reply.finish(request.measure));
        }
    };
    #[cfg(feature = "fixture")]
    let prepare = || -> Result<_> {
        use std::os::windows::ffi::OsStrExt;
        let scratch =
            std::env::var_os("AVE_TEST_TMP_ROOT").ok_or("AVE_TEST_TMP_ROOT is required")?;
        let scratch = admission::full_path(&scratch.encode_wide().collect::<Vec<_>>())?;
        admission::FixtureContainment::check(&scratch, &path, FIXTURE_PREFIX)
    };
    #[cfg(feature = "fixture")]
    let fixture = match prepare() {
        Ok(prepared) => prepared,
        Err(error) => {
            diagnose(&error.to_string());
            return 2;
        }
    };
    #[cfg(not(feature = "fixture"))]
    let fixture = admission::FixtureContainment {};
    let output = transaction(request, &path, &fixture, fault);
    fault.stop(Fault::BeforeReply);
    send(stdout, &output)
}

fn send(stdout: crate::windows::Raw, output: &str) -> u8 {
    if output.len() > MAX_REPLY
        || write_all(stdout, &output.as_bytes()[REPLY_PREFIX.len()..]).is_err()
        || write_all(stdout, STDOUT_LINE_ENDING.as_bytes()).is_err()
    {
        return 3;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_is_bounded_and_canonical_and_keeps_utf16_units() {
        let valid =
            format!("{PREFIX}44003a005c0000d8{START_FIELD}1073741823{MEASURE_FIELD}false}}");
        let request = parse(&valid).unwrap();
        assert_eq!(request.home, [68, 58, 92, 0xd800]);
        assert_eq!(request.start, START_LIMIT - 1);
        for invalid in [
            valid.replace("1073741823", "1073741824"),
            valid.replace("1073741823", "01"),
            valid.replace("00d8", "0000"),
            valid.replace("00d8", "00D8"),
            valid.replace("false", "false,\"fault\":true"),
            format!("{valid}\n"),
        ] {
            assert!(parse(&invalid).is_none());
        }
    }

    #[test]
    fn output_escapes_every_utf16_code_unit_requiring_escaping() {
        let mut json = String::new();
        quote(&mut json, [b'x' as u16, 34, 92, 0xd800, 0x2603, 10]);
        assert_eq!(json, r#""x\u0022\u005c\ud800\u2603\u000a""#);
    }
}
