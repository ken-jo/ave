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

/// A resolved account name is reused for its SID within one request; a failed lookup is tried again each time.
fn cached_account(
    cache: &mut BTreeMap<String, String>,
    sid: &str,
    lookup: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if let Some(account) = cache.get(sid) {
        return Some(account.clone());
    }
    let account = lookup()?;
    cache.insert(sid.to_owned(), account.clone());
    Some(account)
}

fn descriptor_json(
    handle: Raw,
    facts: &Facts,
    access: bool,
    account_cache: &mut BTreeMap<String, String>,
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
    render_descriptor(handle, facts, &security, sacl, account_cache)
}

fn render_descriptor(
    handle: Raw,
    facts: &Facts,
    security: &Descriptor,
    sacl: Option<String>,
    account_cache: &mut BTreeMap<String, String>,
) -> Option<String> {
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
            let account_json = cached_account(account_cache, &sid_json, || {
                security::account_text(sid).map(|text| json(&text))
            });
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
    let punctuation = usize::from(!first) + 1;
    output_size + row_size + punctuation + STDOUT_LINE_ENDING.len() <= MAX_REPLY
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

fn batch(args: &[Vec<u16>], dacl: bool, input: &mut impl Read) -> Result<String, u8> {
    let (mut parent, mut content, mut framed, mut access) = (false, false, false, false);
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
        } else {
            return Err(2);
        }
        operands = rest;
    }
    let parsed;
    let paths = if framed {
        if !parent || content || !operands.is_empty() {
            return Err(2);
        }
        parsed = parse_frame(input).ok_or(2_u8)?;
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
    let mut output = String::from("[");
    // Account names are looked up once per SID within this request only; the cache ends with it.
    let mut account_cache = BTreeMap::new();
    for (index, path) in paths.iter().enumerate() {
        let first = index == 0;
        let pin_path = if access { pin_local } else { pin };
        let pinned = pin_path(path, content).ok_or_else(|| {
            diagnose("could not read path facts");
            4_u8
        })?;
        let facts = pinned.facts.last().ok_or(4_u8)?;
        let mut row = path_row(&pinned.facts, |len| {
            !framed || framed_row_fits(output.len(), len, first)
        })
        .ok_or(4_u8)?;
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
        if framed && !framed_row_fits(output.len(), row.len(), first) {
            return Err(4);
        }
        if !first {
            output.push(',');
        }
        output.push_str(&row);
    }
    output.push(']');
    Ok(output)
}

pub fn run(args: &[Vec<u16>], dacl: bool) -> u8 {
    request(args, dacl, &mut std::io::stdin().lock())
}

pub fn request(args: &[Vec<u16>], dacl: bool, input: &mut impl Read) -> u8 {
    let result = match args.split_first() {
        Some((flag, paths)) if dacl && eq(flag, "--file-access") => file_access(paths),
        _ => batch(args, dacl, input),
    };
    publish(result)
}

fn publish(result: Result<String, u8>) -> u8 {
    match result {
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

// Only a live connection can acknowledge a previously returned full observation.
#[derive(PartialEq, Eq)]
struct RootEvidence {
    path: Vec<u16>,
    chain: Vec<(Option<bool>, FileId, Tag, Vec<u16>, Vec<u16>)>,
    token: String,
    owner: Option<Vec<u8>>,
    group: Option<Vec<u8>>,
    control: u16,
    acl: Option<Vec<u8>>,
    access_acl: Option<Vec<u8>>,
    sacl: String,
}

#[derive(Default)]
pub struct HomeRoot(Option<(String, RootEvidence)>);

impl HomeRoot {
    #[allow(dead_code)] // Used by the authenticated dispatcher.
    pub fn request(&mut self, args: &[Vec<u16>]) -> u8 {
        publish(self.observe(args))
    }

    fn observe(&mut self, args: &[Vec<u16>]) -> Result<String, u8> {
        let previous = self.0.take();
        let [accepted, request, path] = args else {
            return Err(2);
        };
        let identifier = |units: &[u16]| {
            let value = String::from_utf16(units).ok()?;
            (value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())).then_some(value)
        };
        let request = identifier(request).ok_or(2_u8)?;
        let accepted = if eq(accepted, "-") {
            None
        } else {
            Some(identifier(accepted).ok_or(2_u8)?)
        };
        if path.is_empty() || path.starts_with(&[45, 45]) || accepted.as_ref() == Some(&request) {
            return Err(2);
        }
        let token = token_json().ok_or(4_u8)?;
        let pinned = pin_local(path, false).ok_or(4_u8)?;
        let facts = pinned.facts.last().ok_or(4_u8)?;
        if facts.exists != Some(true) {
            let row = path_row(&pinned.facts, |_| true).ok_or(4_u8)?;
            if !verify(&pinned) {
                return Err(4);
            }
            return Ok(format!(r#"[{row}{token},"identity":null}}]"#));
        }
        if facts.tag.attributes & (DIRECTORY | REPARSE) == 0 && facts.legacy.links != 1 {
            return Err(4);
        }
        let file = pinned.handles.last().ok_or(4_u8)?.raw();
        let (descriptor, label, dynamic) = Descriptor::read_file_access(file).ok_or(4_u8)?;
        let label = label_json(label);
        let (owner, group) = descriptor.sids().ok_or(4_u8)?;
        let evidence = RootEvidence {
            path: path.clone(),
            chain: pinned
                .facts
                .iter()
                .map(|item| {
                    (
                        item.exists,
                        item.id,
                        item.tag,
                        item.canonical.clone(),
                        item.target.clone(),
                    )
                })
                .collect(),
            token,
            owner,
            group,
            control: descriptor.control,
            acl: if descriptor.null_dacl() {
                None
            } else {
                Some(descriptor.raw_dacl().ok_or(4_u8)?.to_vec())
            },
            access_acl: descriptor
                .raw_access_sacl()
                .ok_or(4_u8)?
                .map(<[u8]>::to_vec),
            sacl: format!(
                r#","sacl":{{"integrityLabel":{label},"dynamicAccessControl":{dynamic}}}"#
            ),
        };
        // ChangeTime guards this observation only. Directory activity between reads is immaterial.
        if let Some((id, prior)) = previous {
            if accepted.as_ref() == Some(&id) && evidence == prior {
                if basic(file).map_err(|_| 4_u8)?.change != facts.change || !verify(&pinned) {
                    return Err(4);
                }
                self.0 = Some((id.clone(), prior));
                return Ok(format!("={id}:{request}"));
            }
        }
        let row = path_row(&pinned.facts, |_| true).ok_or(4_u8)?;
        let rendered = render_descriptor(
            file,
            facts,
            &descriptor,
            Some(evidence.sacl.clone()),
            &mut BTreeMap::new(),
        )
        .ok_or(4_u8)?;
        if !verify(&pinned) {
            return Err(4);
        }
        // Carry unrendered control and ACL bytes for equality across helper turnover.
        let raw = hex(evidence
            .acl
            .iter()
            .chain(&evidence.access_acl)
            .flatten()
            .copied());
        let output = format!(
            r#"[{row}{},"rootSecurity":"{:04x}{raw}",{}]"#,
            evidence.token,
            evidence.control,
            &rendered[1..]
        );
        self.0 = Some((request, evidence));
        Ok(output)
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
    let mut root = HomeRoot::default();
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
            Some((verb, rest)) if eq(verb, "--home-root") => root.observe(rest),
            Some((verb, rest)) if eq(verb, "--pin") => batch(rest, false, &mut std::io::empty()),
            Some((verb, rest))
                if eq(verb, "--dacl")
                    && rest.iter().all(|arg| eq(arg, "--access") || !arg.starts_with(&[45, 45])) =>
            {
                batch(rest, true, &mut std::io::empty())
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

    #[test]
    fn root_comparison_requires_a_matching_connection_path_and_observation() {
        let fixture = std::env::temp_dir().join(format!("root-observation-{}", std::process::id()));
        std::fs::create_dir(&fixture).unwrap();
        let path = fixture.to_string_lossy().encode_utf16().collect::<Vec<_>>();
        let first = "a".repeat(32);
        let second = "b".repeat(32);
        let mut root = HomeRoot::default();
        let initial = [ascii("-"), ascii(&first), path.clone()];
        let next = [ascii(&first), ascii(&second), path];
        assert!(root.observe(&initial).unwrap().starts_with("[{"));
        assert_eq!(root.observe(&next).unwrap(), format!("={first}:{second}"));
        assert!(
            HomeRoot::default()
                .observe(&next)
                .unwrap()
                .starts_with("[{")
        );
        root.0.as_mut().unwrap().1.acl = Some(vec![0; 8]);
        assert!(root.observe(&next).unwrap().starts_with("[{"));
        let next = [ascii(&second), ascii(&first), next[2].clone()];
        root.0.as_mut().unwrap().1.control ^= 1;
        assert!(root.observe(&next).unwrap().starts_with("[{"));
        let next = [ascii(&first), ascii(&second), next[2].clone()];
        root.0.as_mut().unwrap().1.access_acl = Some(vec![0; 8]);
        assert!(root.observe(&next).unwrap().starts_with("[{"));
        std::fs::remove_dir(fixture).unwrap();
        assert_eq!(root.observe(&next[..2]), Err(2));
        assert_eq!(
            root.observe(&[ascii("-"), ascii("bad"), ascii("path")]),
            Err(2)
        );
    }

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

    #[test]
    fn account_names_are_cached_only_when_resolved_and_only_within_one_request() {
        let mut lookups = 0;
        let mut request = BTreeMap::new();
        let mut resolve = |cache: &mut BTreeMap<String, String>, sid: &str, name: Option<&str>| {
            cached_account(cache, sid, || {
                lookups += 1;
                name.map(str::to_owned)
            })
        };
        // A resolved name is looked up once per SID; a failed lookup is tried again for every ACE.
        assert_eq!(
            resolve(&mut request, "S-1-5-18", Some("SYSTEM")).as_deref(),
            Some("SYSTEM")
        );
        assert_eq!(
            resolve(&mut request, "S-1-5-18", None).as_deref(),
            Some("SYSTEM")
        );
        assert_eq!(resolve(&mut request, "S-1-5-32-544", None), None);
        assert_eq!(
            resolve(&mut request, "S-1-5-32-544", Some("Administrators")).as_deref(),
            Some("Administrators")
        );
        // A new request starts empty.
        let mut next = BTreeMap::new();
        assert_eq!(
            resolve(&mut next, "S-1-5-18", Some("SYSTEM")).as_deref(),
            Some("SYSTEM")
        );
        drop(resolve);
        assert_eq!(lookups, 4);
    }
}
