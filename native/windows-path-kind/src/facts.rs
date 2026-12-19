use crate::pin::{Facts, pin, pin_local, verify};
use crate::security::{self, Descriptor};
use crate::windows::*;
use std::collections::BTreeMap;
use std::fmt::Write;
use std::io::{BufRead, Read};

const MAX_FRAME: usize = 1024 * 1024;
const MAX_PATHS: usize = 2048;
pub(crate) const MAX_REPLY: usize = 8 * 1024 * 1024;
const MAX_CONTENT: i64 = 1024 * 1024;
// A framed --dacl --stdin request without --parent exits 6 when its reply would pass MAX_REPLY: the caller may split
// the request. Every other failure, and an overflow in any other mode, keeps exit 4.
fn reply_overflow_exit(framed: bool, parent: bool) -> u8 {
    if framed && !parent { 6 } else { 4 }
}
// With --group-times, each run of GROUP_PATHS operands is answered as its own request would be: account names are
// looked up afresh, and each run is written as soon as it is read, as one line led by its elapsed microseconds, so
// the caller can hold every run to its own deadline.
const GROUP_PATHS: usize = 16;
const FILE_DACL_CONTROL_MASK: u16 = security::SE_DACL_PROTECTED | 0x0400 | 0x0100 | 0x0004;

fn parse_frame(input: &mut impl Read) -> Option<Vec<Vec<u16>>> {
    fn length(input: &mut impl Read) -> Option<usize> {
        let mut bytes = [0; 4];
        input.read_exact(&mut bytes).ok()?;
        Some(u32::from_le_bytes(bytes) as usize)
    }
    let size = length(input)?;
    if !(4..=MAX_FRAME).contains(&size) {
        return None;
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).ok()?;
    if input.read(&mut [0]).ok()? != 0 {
        return None;
    }
    let mut body = bytes.as_slice();
    let count = length(&mut body)?;
    if !(1..=MAX_PATHS).contains(&count) {
        return None;
    }
    let mut paths = Vec::with_capacity(count);
    for _ in 0..count {
        let size = length(&mut body)?;
        if size == 0 {
            return None;
        }
        let (bytes, tail) = body.split_at_checked(size)?;
        let path: Vec<_> = std::str::from_utf8(bytes).ok()?.encode_utf16().collect();
        if path.len() >= 32768 || path.contains(&0) {
            return None;
        }
        paths.push(path);
        body = tail;
    }
    body.is_empty().then_some(paths)
}

fn json(text: &[u16]) -> String {
    let Ok(text) = String::from_utf16(text) else {
        return "null".into();
    };
    let mut output = String::from("\"");
    for ch in text.chars() {
        match ch {
            '"' | '\\' => {
                output.push('\\');
                output.push(ch);
            }
            '\0'..='\u{1f}' => {
                write!(output, "\\u{:04x}", ch as u32).unwrap();
            }
            _ => output.push(ch),
        }
    }
    output.push('"');
    output
}

fn optional_json(text: &[u16]) -> String {
    if text.is_empty() {
        "null".into()
    } else {
        json(text)
    }
}

fn identity(id: FileId) -> String {
    format!(
        r#""volumeSerial":"0x{:016x}","fileId":"0x{}""#,
        id.volume,
        hex(id.bytes.into_iter().rev())
    )
}

fn facts_json(facts: &Facts) -> String {
    if facts.exists != Some(true) {
        let exists = if facts.exists == Some(false) {
            "false"
        } else {
            "null"
        };
        return format!(
            r#"{{"exists":{exists},"canonical":null,"volumeSerial":null,"fileId":null,"volumeSerialNumber":null,"fileIndex":null,"fileSystemName":null,"changeTime":null,"attributes":0,"reparseTag":0,"reparseTarget":null,"directory":false}}"#
        );
    }
    format!(
        r#"{{"exists":true,"canonical":{},{},"volumeSerialNumber":"0x{:016x}","fileIndex":"0x{:016x}","fileSystemName":{},"changeTime":"0x{:016x}","attributes":{},"reparseTag":{},"reparseTarget":{},"directory":{}}}"#,
        json(&facts.canonical),
        identity(facts.id),
        facts.legacy.volume,
        facts.legacy.index(),
        optional_json(&facts.filesystem),
        facts.change as u64,
        facts.tag.attributes,
        facts.tag.reparse,
        optional_json(&facts.target),
        facts.tag.attributes & DIRECTORY != 0
    )
}

fn label_json(label: Option<security::IntegrityLabel>) -> String {
    match label {
        Some(label) => format!(
            r#"{{"sid":{},"policy":{},"flags":{}}}"#,
            json(&label.sid),
            label.policy,
            label.flags
        ),
        None => "null".into(),
    }
}

fn descriptor_json(
    handle: Raw,
    facts: &Facts,
    access: bool,
    account_cache: &mut BTreeMap<String, Option<String>>,
) -> Option<String> {
    let (security, sacl) = if access {
        let (descriptor, label, dynamic_access_control) = Descriptor::read_file_access(handle)?;
        let label = label_json(label);
        (
            descriptor,
            Some(format!(
                r#","sacl":{{"integrityLabel":{label},"dynamicAccessControl":{dynamic_access_control}}}"#
            )),
        )
    } else {
        (Descriptor::read(handle)?, None)
    };
    let owner = json(&security.owner_text()?);
    let mut output = format!(r#"{{"identity":{{{}}},"owner":{owner}"#, identity(facts.id));
    if security.has_group() {
        write!(
            output,
            r#","group":{}"#,
            json(&security.group_text()?)
        )
        .unwrap();
    }
    write!(
        output,
        r#","protected":{},"nullDacl":{},"aces":["#,
        security.control & security::SE_DACL_PROTECTED != 0,
        security.null_dacl()
    )
    .unwrap();
    for (index, ace) in security.aces().enumerate() {
        let ace = ace?;
        let mask = ace.mask()?;
        let offset = match ace.kind() {
            0 | 1 => Some(8),
            5 | 6 => Some(12 + ace.object_flags()?.count_ones() as usize * 16),
            _ => None,
        };
        let (sid, account) = if let Some(offset) = offset {
            let sid = ace.sid(offset)?;
            let sid_json = json(&security::sid_text(sid).ok()?);
            let account_json = account_cache
                .entry(sid_json.clone())
                .or_insert_with(|| {
                    #[cfg(test)]
                    tests::ACCOUNT_LOOKUPS.with(|count| count.set(count.get() + 1));
                    security::account_text(sid).map(|text| json(&text))
                })
                .clone();
            (sid_json, account_json)
        } else {
            ("null".into(), None)
        };
        if index != 0 {
            output.push(',');
        }
        write!(
            output,
            r#"{{"type":{},"flags":{},"mask":{mask},"sid":{sid}"#,
            ace.kind(),
            ace.flags()
        )
        .unwrap();
        if let Some(account) = account {
            write!(output, r#","account":{account}"#).unwrap();
        }
        output.push('}');
    }
    output.push(']');
    if let Some(sacl) = sacl {
        if basic(handle).ok()?.change != facts.change {
            return None;
        }
        output.push_str(&sacl);
    }
    output.push('}');
    Some(output)
}

fn token_json() -> Option<String> {
    let token = security::context()?;
    Some(format!(
        r#","currentUserSid":{},"elevated":{}"#,
        json(&token.user),
        token.elevated
    ))
}

fn content_json(file: Raw) -> Result<String, u8> {
    let size = size(file).map_err(|_| 4_u8)?;
    if size < 0 {
        return Err(4);
    }
    if size > MAX_CONTENT {
        return Err(5);
    }
    let mut bytes = vec![0; size as usize];
    if !bytes.is_empty() && read(file, &mut bytes) != Ok(size as usize) {
        return Err(4);
    }
    Ok(format!("\"{}\"", hex(bytes)))
}

fn framed_row_fits(output_size: usize, row_size: usize, first: bool) -> bool {
    row_fits_within(MAX_REPLY, output_size, row_size, first)
}

fn row_fits_within(reply_limit: usize, output_size: usize, row_size: usize, first: bool) -> bool {
    let punctuation = usize::from(!first) + 1;
    output_size + row_size + punctuation + STDOUT_LINE_ENDING.len() <= reply_limit
}

fn file_access_row(path: &[u16]) -> Option<String> {
    let pinned = pin_local(path, false)?;
    let (facts, ancestors) = pinned.facts.split_last()?;
    if ancestors.is_empty()
        || facts.exists != Some(true)
        || facts.tag.attributes & (DIRECTORY | REPARSE) != 0
        || facts.legacy.links != 1
    {
        return None;
    }
    let file = pinned.handles.last()?.raw();
    let (descriptor, label, dynamic_access_control) = Descriptor::read_file_access(file)?;
    if basic(file).ok()?.change != facts.change || !verify(&pinned) {
        return None;
    }
    let owner = json(&descriptor.owner_text()?);
    let label = label_json(label);
    let mut count = 0;
    let acl = if let Some(revision) = descriptor.dacl_revision() {
        let mut bytes = vec![revision];
        for ace in descriptor.aces() {
            bytes.extend_from_slice(ace?.bytes());
            count += 1;
        }
        format!("\"{}\"", hex(bytes))
    } else {
        "null".into()
    };
    Some(format!(
        r#"{{"volumeSerialNumber":"0x{:016x}","fileIndex":"0x{:016x}","changeTime":"0x{:016x}","ownerSid":{owner},"control":{},"aceCount":{count},"aclHex":{acl},"integrityLabel":{label},"dynamicAccessControl":{dynamic_access_control}}}"#,
        facts.legacy.volume,
        facts.legacy.index(),
        facts.change as u64,
        descriptor.control & FILE_DACL_CONTROL_MASK
    ))
}

fn file_access(paths: &[Vec<u16>]) -> Result<String, u8> {
    if paths.is_empty() {
        return Err(2);
    }
    let mut output = String::from("[");
    for (index, path) in paths.iter().enumerate() {
        let row = file_access_row(path).ok_or(4_u8)?;
        if !framed_row_fits(output.len(), row.len(), index == 0) {
            return Err(4);
        }
        if index != 0 {
            output.push(',');
        }
        output.push_str(&row);
    }
    output.push(']');
    Ok(output)
}

// The caller adds any extra fields and closes the object.
fn path_row(facts: &[Facts], fits: impl Fn(usize) -> bool) -> Option<String> {
    let (leaf, ancestors) = facts.split_last()?;
    let mut row = facts_json(leaf);
    row.pop();
    row.push_str(",\"ancestors\":[");
    for (position, ancestor) in ancestors.iter().enumerate() {
        if position != 0 {
            row.push(',');
        }
        row.push_str(&facts_json(ancestor));
        if !fits(row.len()) {
            return None;
        }
    }
    row.push(']');
    Some(row)
}

pub(crate) fn held_reply(facts: &[Facts], limit: usize) -> Option<String> {
    let mut row = path_row(facts, |len| len + "[]}]\n".len() <= limit)?;
    if row.len() + "[}]\n".len() > limit {
        return None;
    }
    row.insert(0, '[');
    row.push_str("}]\n");
    Some(row)
}

fn batch(args: &[Vec<u16>], dacl: bool) -> Result<String, u8> {
    batch_with(
        args,
        dacl,
        || parse_frame(&mut std::io::stdin().lock()),
        MAX_REPLY,
    )
}

fn batch_with(
    args: &[Vec<u16>],
    dacl: bool,
    read_frame: impl FnOnce() -> Option<Vec<Vec<u16>>>,
    reply_limit: usize,
) -> Result<String, u8> {
    // Only a one-shot request writes its runs as it goes; the boot session refuses --group-times.
    batch_streamed(args, dacl, read_frame, reply_limit, &mut |_| Err(2))
}

/// With --group-times every run is handed to `emit_group` as it completes and the returned reply is empty.
fn batch_streamed(
    args: &[Vec<u16>],
    dacl: bool,
    read_frame: impl FnOnce() -> Option<Vec<Vec<u16>>>,
    reply_limit: usize,
    emit_group: &mut dyn FnMut(&str) -> Result<(), u8>,
) -> Result<String, u8> {
    let (mut parent, mut content, mut framed, mut access, mut group_times) =
        (false, false, false, false, false);
    let mut operands = args;
    while let Some((flag, rest)) = operands.split_first() {
        if !flag.starts_with(&[45, 45]) {
            break;
        }
        if dacl && eq(flag, "--parent") {
            parent = true;
        } else if dacl && eq(flag, "--content") {
            content = true;
        } else if dacl && eq(flag, "--access") {
            access = true;
        } else if dacl && !framed && eq(flag, "--stdin") {
            framed = true;
        } else if dacl && !group_times && eq(flag, "--group-times") {
            group_times = true;
        } else {
            return Err(2);
        }
        operands = rest;
    }
    if group_times && (!framed || parent || content) {
        return Err(2);
    }
    let parsed;
    let paths = if framed {
        if content || !operands.is_empty() {
            return Err(2);
        }
        parsed = read_frame().ok_or(2_u8)?;
        &parsed[..]
    } else {
        if operands.is_empty() {
            return Err(2);
        }
        operands
    };
    let context = if dacl {
        token_json().ok_or(4_u8)?
    } else {
        String::new()
    };
    let overflow = reply_overflow_exit(framed, parent);
    let groups = paths.len().div_ceil(GROUP_PATHS);
    // Room for each run's leading time: up to 20 digits and a space.
    let reply_limit = if group_times {
        reply_limit.saturating_sub(21 * groups)
    } else {
        reply_limit
    };
    // Bytes of the runs already written; the reply limit covers every line of the request.
    let mut streamed = 0;
    let mut group_started = std::time::Instant::now();
    let mut output = String::from("[");
    // Account names are looked up once per SID within this request only; the cache ends with it.
    let mut account_cache = BTreeMap::new();
    for (index, path) in paths.iter().enumerate() {
        let first = index == 0 || group_times && index % GROUP_PATHS == 0;
        if group_times && index % GROUP_PATHS == 0 {
            account_cache.clear();
            group_started = std::time::Instant::now();
        }
        let pin_path = if access { pin_local } else { pin };
        let pinned = pin_path(path, content).ok_or_else(|| {
            diagnose("could not read path facts");
            4_u8
        })?;
        let facts = pinned.facts.last().ok_or(4_u8)?;
        let mut row = path_row(&pinned.facts, |len| {
            !framed || row_fits_within(reply_limit, streamed + output.len(), len, first)
        })
        .ok_or(overflow)?;
        if dacl {
            row.push_str(&context);
            let mut bytes = "null".into();
            if facts.exists == Some(true) {
                if access
                    && facts.tag.attributes & (DIRECTORY | REPARSE) == 0
                    && facts.legacy.links != 1
                {
                    return Err(4);
                }
                let file = pinned.handles.last().ok_or(4_u8)?.raw();
                let descriptor =
                    descriptor_json(file, facts, access, &mut account_cache).ok_or(4_u8)?;
                if content && facts.tag.attributes & REPARSE == 0 {
                    if facts.tag.attributes & DIRECTORY != 0 {
                        return Err(4);
                    }
                    bytes = content_json(file)?;
                }
                row.push(',');
                row.push_str(&descriptor[1..descriptor.len() - 1]);
            } else {
                row.push_str(",\"identity\":null");
            }
            if parent {
                row.push_str(",\"parent\":");
                let last = pinned.facts.len() - 1;
                if last > 0 && pinned.facts[last - 1].exists == Some(true) {
                    row.push_str(
                        &descriptor_json(
                            pinned.handles[last - 1].raw(),
                            &pinned.facts[last - 1],
                            access,
                            &mut account_cache,
                        )
                        .ok_or(4_u8)?,
                    );
                } else {
                    row.push_str("null");
                }
            }
            if content {
                write!(row, ",\"contentHex\":{bytes}").unwrap();
            }
        }
        if !verify(&pinned) {
            return Err(4);
        }
        if framed {
            write!(row, ",\"requestPath\":{}", json(path)).unwrap();
        }
        row.push('}');
        if framed && !row_fits_within(reply_limit, streamed + output.len(), row.len(), first) {
            return Err(overflow);
        }
        if !first {
            output.push(',');
        }
        output.push_str(&row);
        if group_times && (index % GROUP_PATHS == GROUP_PATHS - 1 || index + 1 == paths.len()) {
            let line = format!("{} {output}]", group_started.elapsed().as_micros());
            emit_group(&line)?;
            streamed += line.len() + STDOUT_LINE_ENDING.len();
            output = String::from("[");
        }
    }
    if group_times {
        return Ok(String::new());
    }
    output.push(']');
    Ok(output)
}

pub fn run(args: &[Vec<u16>], dacl: bool) -> u8 {
    let result = match args.split_first() {
        Some((flag, paths)) if dacl && eq(flag, "--file-access") => file_access(paths),
        _ => batch_streamed(
            args,
            dacl,
            || parse_frame(&mut std::io::stdin().lock()),
            MAX_REPLY,
            &mut |line| emit(line).map_err(|_| 3),
        ),
    };
    match result {
        Ok(output) if output.is_empty() => 0,
        Ok(output) => {
            if emit(&output).is_ok() {
                0
            } else {
                3
            }
        }
        Err(code) => code,
    }
}

// A private stdio session for the desktop boot. Each request runs the same
// handle walk and releases all observations before accepting another request.
pub fn serve_boot() -> u8 {
    const MAX_ARGV_BYTES: usize = 32767 * 2;
    if emit("AVBF1").is_err() {
        return 3;
    }
    let mut input = std::io::stdin().lock();
    let mut previous_id = 0;
    loop {
        match input.fill_buf() {
            Ok([]) => return 0,
            Ok(_) => {}
            Err(_) => return 2,
        }
        let mut header = [0; 8];
        if input.read_exact(&mut header).is_err() {
            return 2;
        }
        let size = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        let id = u32::from_le_bytes(header[4..].try_into().unwrap());
        if id <= previous_id || size == 0 || size > MAX_ARGV_BYTES || size % 2 != 0 {
            return 2;
        }
        previous_id = id;
        let mut bytes = vec![0; size];
        if input.read_exact(&mut bytes).is_err() {
            return 2;
        }
        let units: Vec<_> = bytes
            .chunks_exact(2)
            .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
            .collect();
        let args: Vec<_> = units.split(|unit| *unit == 0).map(<[u16]>::to_vec).collect();
        let result = match args.split_first() {
            Some((verb, rest)) if eq(verb, "--pin") => batch(rest, false),
            Some((verb, rest))
                if eq(verb, "--dacl")
                    && rest.iter().all(|arg| eq(arg, "--access") || !arg.starts_with(&[45, 45])) =>
            {
                batch(rest, true)
            }
            _ => Err(2),
        };
        // JSON escapes line endings. The fixed-width ID binds the reply to the
        // request, followed by the corresponding one-shot status digit.
        let reply = match result {
            Ok(output) => format!("{id:08x}0{output}"),
            Err(code) => format!("{id:08x}{code}"),
        };
        if emit(&reply).is_err() {
            return 3;
        }
    }
}

fn ordinary(handle: Raw) -> Option<bool> {
    let tag = tag(handle).ok()?;
    (tag.attributes & REPARSE == 0).then_some(tag.attributes & DIRECTORY != 0)
}

fn leading_denies(handle: Raw, sid: Raw) -> Option<(u32, u32)> {
    let security = Descriptor::read(handle)?;
    let (mut mask, mut inheritable) = (0, 0);
    for ace in security.aces() {
        let ace = ace?;
        if ace.kind() != 1 || ace.flags() & 0x10 != 0 {
            break;
        }
        let trustee = ace.sid(8)?;
        if unsafe { security::EqualSid(sid, trustee) } == 0 || ace.flags() & 8 != 0 {
            continue;
        }
        mask |= ace.mask()?;
        if ace.flags() & 7 == 3 {
            inheritable |= ace.mask()?;
        }
    }
    Some((mask, inheritable))
}

fn deny_row(input: &[u16], sid: Raw) -> Option<String> {
    let pinned = pin(input, false)?;
    let mut directory = false;
    for handle in &pinned.handles {
        directory = ordinary(handle.raw())?;
    }
    let (deny, inherit, parent) = if pinned.facts.last()?.exists == Some(false) {
        directory = false;
        (0, 0, 0)
    } else {
        let [.., parent, target] = &pinned.handles[..] else {
            return None;
        };
        let (mask, inherit) = leading_denies(target.raw(), sid)?;
        let (parent, _) = leading_denies(parent.raw(), sid)?;
        for handle in &pinned.handles {
            ordinary(handle.raw())?;
        }
        (mask, inherit, parent)
    };
    Some(format!(
        r#"{{"denyMask":{deny},"inheritableMask":{inherit},"parentMask":{parent},"directory":{directory}}}"#
    ))
}

pub fn deny(args: &[Vec<u16>]) -> u8 {
    let Some(sid) = args
        .first()
        .filter(|_| args.len() >= 2)
        .and_then(|sid| security::parse_sid(sid))
    else {
        diagnose("invalid deny DACL request");
        return 2;
    };
    let mut out = String::from("[");
    for (index, path) in args[1..].iter().enumerate() {
        let Some(row) = deny_row(path, sid.0) else {
            diagnose("could not verify deny DACL handles");
            return 4;
        };
        if index != 0 {
            out.push(',');
        }
        out.push_str(&row);
    }
    out.push(']');
    if emit(&out).is_ok() { 0 } else { 3 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(path: &[u8]) -> Vec<u8> {
        let length = path.len() as u32;
        [
            (8 + length).to_le_bytes().as_slice(),
            &1_u32.to_le_bytes(),
            &length.to_le_bytes(),
            path,
        ]
        .concat()
    }

    #[test]
    fn frame_requires_valid_utf8_and_eof() {
        let valid = frame("D:\\é😀".as_bytes());
        assert_eq!(
            parse_frame(&mut valid.as_slice()),
            Some(vec![ascii("D:\\é😀")])
        );
        for bytes in [
            frame(&[0xc0, 0x80]),
            frame(b"a\0b"),
            valid[..valid.len() - 1].to_vec(),
            [valid, vec![0]].concat(),
        ] {
            assert!(parse_frame(&mut bytes.as_slice()).is_none());
        }
        assert!(parse_frame(&mut (MAX_FRAME as u32 + 1).to_le_bytes().as_slice()).is_none());
    }

    #[test]
    fn framed_reply_accepts_the_exact_wire_budget() {
        assert!(framed_row_fits(1, MAX_REPLY - 4, true));
        assert!(framed_row_fits(128, MAX_REPLY - 132, false));
    }

    #[test]
    fn framed_reply_rejects_the_first_byte_over_the_wire_budget() {
        assert!(!framed_row_fits(1, MAX_REPLY - 3, true));
        assert!(!framed_row_fits(128, MAX_REPLY - 131, false));
    }

    #[test]
    fn held_reply_uses_pin_fields_and_counts_the_single_lf() {
        let row = |path: &str| Facts {
            exists: Some(true),
            canonical: ascii(path),
            tag: Tag {
                attributes: DIRECTORY,
                reparse: 0,
            },
            ..Facts::default()
        };
        let root = row(r"C:\");
        let parent = row(r"C:\parent");
        let leaf = row(r"C:\parent\leaf");
        let expected = format!(
            "[{},\"ancestors\":[{},{}]}}]\n",
            facts_json(&leaf).trim_end_matches('}'),
            facts_json(&root),
            facts_json(&parent)
        );
        let rows = [root, parent, leaf];
        assert_eq!(
            held_reply(&rows, expected.len()).as_deref(),
            Some(expected.as_str())
        );
        assert!(held_reply(&rows, expected.len() - 1).is_none());

        let root_only = held_reply(&rows[..1], MAX_REPLY).unwrap();
        assert!(root_only.ends_with(",\"ancestors\":[]}]\n"));
        assert!(held_reply(&rows[..1], root_only.len() - 1).is_none());
    }

    #[test]
    fn identity_and_wide_values_are_lossless() {
        let id = FileId {
            volume: u64::MAX,
            bytes: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2],
        };
        assert_eq!(
            identity(id),
            r#""volumeSerial":"0xffffffffffffffff","fileId":"0x02000000000000000000000000000001""#
        );
        assert_eq!(json(&[0xd800]), "null");
        assert_eq!(json(&ascii("é\\\n")), "\"é\\\\\\u000a\"");
    }

    thread_local! {
        pub(super) static ACCOUNT_LOOKUPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    #[test]
    fn account_names_are_cached_within_one_request_only() {
        let paths = [ascii(r"C:\Windows"), ascii(r"C:\Windows\System32")];
        let lookups = || {
            ACCOUNT_LOOKUPS.with(|count| count.set(0));
            let output = batch(&paths, true).expect("DACL facts for the Windows directory");
            (ACCOUNT_LOOKUPS.with(|count| count.get()), output)
        };
        let (first, first_output) = lookups();
        let (second, second_output) = lookups();
        let ace_sids = first_output.matches(r#""sid":"S-"#).count();
        assert!(
            first > 0 && first < ace_sids,
            "{first} lookups for {ace_sids} ACE SIDs"
        );
        // A second request looks every SID up again: nothing carries over between requests.
        assert_eq!(second, first);
        assert_eq!(second_output, first_output);
    }

    #[test]
    fn only_framed_requests_without_parent_report_reply_overflow_apart() {
        assert_eq!(reply_overflow_exit(true, false), 6);
        assert_eq!(reply_overflow_exit(true, true), 4);
        assert_eq!(reply_overflow_exit(false, false), 4);
        assert_eq!(reply_overflow_exit(false, true), 4);
    }

    #[test]
    fn exit_6_is_only_the_reply_overflow_of_a_framed_dacl_request_without_parent() {
        let windows = ascii(r"C:\Windows");
        let request = |flags: &[&str], paths: Vec<Vec<u16>>, reply_limit: usize| {
            let args: Vec<_> = flags.iter().map(|flag| ascii(flag)).collect();
            batch_with(&args, true, || Some(paths), reply_limit)
        };
        let fits = request(&["--stdin"], vec![windows.clone()], MAX_REPLY)
            .expect("DACL facts for the Windows directory");
        let first_row_limit = fits.len() + STDOUT_LINE_ENDING.len();
        assert!(request(&["--stdin"], vec![windows.clone()], first_row_limit).is_ok());
        // One byte short of the reply: the request may be split.
        assert_eq!(
            request(&["--stdin"], vec![windows.clone()], first_row_limit - 1),
            Err(6)
        );
        assert_eq!(
            request(
                &["--stdin"],
                vec![windows.clone(), windows.clone()],
                first_row_limit
            ),
            Err(6)
        );
        assert_eq!(
            request(&["--parent", "--stdin"], vec![windows.clone()], 1),
            Err(4)
        );
        assert_ne!(
            batch_with(std::slice::from_ref(&windows), true, || None, 1),
            Err(6)
        );
        // A path the helper cannot pin fails the whole request with 4, as before, even when its reply would not fit.
        for limit in [MAX_REPLY, 1] {
            assert_eq!(
                request(&["--stdin"], vec![ascii("relative\\path")], limit),
                Err(4)
            );
        }
    }

    #[test]
    fn group_times_write_each_16_path_group_as_its_own_request_as_soon_as_it_is_read() {
        let windows = ascii(r"C:\Windows");
        let streamed = |flags: &[&str], paths: Vec<Vec<u16>>, limit: usize| {
            let args: Vec<_> = flags.iter().map(|flag| ascii(flag)).collect();
            let mut lines = Vec::new();
            let reply = batch_streamed(&args, true, || Some(paths), limit, &mut |line| {
                lines.push(line.to_owned());
                Ok(())
            });
            (reply, lines)
        };
        let plain = batch_with(
            &[ascii("--stdin")],
            true,
            || Some(vec![windows.clone(); 17]),
            MAX_REPLY,
        )
        .expect("DACL facts");
        ACCOUNT_LOOKUPS.with(|count| count.set(0));
        streamed(&["--stdin"], vec![windows.clone(); 16], MAX_REPLY)
            .0
            .expect("DACL facts");
        let one_group = ACCOUNT_LOOKUPS.with(|count| count.get());
        ACCOUNT_LOOKUPS.with(|count| count.set(0));
        let (reply, lines) = streamed(
            &["--group-times", "--stdin"],
            vec![windows.clone(); 17],
            MAX_REPLY,
        );
        // Each run is written on its own line, and the second looks its account names up again.
        assert_eq!(reply, Ok(String::new()));
        assert!(one_group > 0);
        assert_eq!(ACCOUNT_LOOKUPS.with(|count| count.get()), 2 * one_group);
        assert_eq!(lines.len(), 2);
        let rows: Vec<&str> = lines
            .iter()
            .map(|line| {
                let (micros, rows) = line.split_once(' ').expect("leading time");
                micros.parse::<u64>().expect("microseconds");
                rows.strip_prefix('[')
                    .and_then(|rows| rows.strip_suffix(']'))
                    .expect("one array per run")
            })
            .collect();
        assert_eq!(format!("[{}]", rows.join(",")), plain);

        // A run past the reply limit exits 6 after the runs before it were written; a failed write ends the request.
        let first_line = lines[0].len() + STDOUT_LINE_ENDING.len();
        let (overflow, written) = streamed(
            &["--group-times", "--stdin"],
            vec![windows.clone(); 17],
            21 * 2 + first_line + 30,
        );
        assert_eq!((overflow, written.len()), (Err(6), 1));
        let args = [ascii("--group-times"), ascii("--stdin")];
        let mut writes = 0;
        let failed = batch_streamed(
            &args,
            true,
            || Some(vec![windows.clone(); 17]),
            MAX_REPLY,
            &mut |_| {
                writes += 1;
                Err(3)
            },
        );
        assert_eq!((failed, writes), (Err(3), 1));

        // The boot session cannot stream, and the flag needs a framed request without --parent or --content.
        assert_eq!(
            batch_with(&args, true, || Some(vec![windows.clone()]), MAX_REPLY),
            Err(2)
        );
        for flags in [
            &["--group-times"][..],
            &["--group-times", "--parent", "--stdin"],
            &["--group-times", "--stdin", "--group-times"],
        ] {
            assert_eq!(streamed(flags, vec![windows.clone()], MAX_REPLY).0, Err(2));
        }
        assert_eq!(
            batch(
                &[ascii("--group-times"), ascii("--stdin"), ascii("--content")],
                true
            ),
            Err(2)
        );
    }

    #[test]
    fn dacl_stdin_rejects_content_or_extra_operands() {
        assert_eq!(batch(&[ascii("--stdin"), ascii("--content")], true), Err(2));
        assert_eq!(
            batch(&[ascii("--stdin"), ascii(r"C:\Windows")], true),
            Err(2)
        );
        assert_eq!(batch(&[ascii("--stdin")], false), Err(2));
    }
}
