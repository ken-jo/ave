//! Existing transcripts only. Never create, truncate or replace a source
//! during append. Deny other writers from validation through durable receipt.
use super::{
    admission,
    configuration::{borrowed_file, digest_base64},
    handles::*,
    replace::{
        home_and_user, open_directory, private_acl, regular, stamp, valid_session_id,
        verify_sessions,
    },
};
use crate::windows::*;
use std::io::{Read, Seek, SeekFrom, Write};

// FILE_APPEND_DATA without FILE_WRITE_DATA protects the prefix in the kernel.
const APPEND_ONLY: u32 = 4;
const REFUSED: &str = "Session append refused";

#[allow(dead_code)] // Only the epoch-bound core may request this operation.
pub fn append_session(
    home_hex: &str,
    message: &str,
    grant: impl FnOnce() -> bool,
) -> Option<String> {
    let end = message.match_indices('\n').nth(8)?.0;
    let body = message.as_bytes().get(end + 1..)?;
    if !message.starts_with("append-v1\n") || body.len() > 1024 * 1024 {
        return None;
    }
    let mut data = Vec::with_capacity(body.len() + 1);
    data.push(b'\n');
    data.extend_from_slice(body);
    publish(home_hex, &message[..end], data, grant)
}

#[allow(dead_code)]
pub fn append_session_stream(
    home_hex: &str,
    header: &str,
    chunks: impl Iterator<Item = Vec<u8>>,
    grant: impl FnOnce() -> bool,
) -> Option<String> {
    if header.len() > 2048 || !header.starts_with("append-stream-v1\n") {
        return None;
    }
    let length = header.split('\n').nth(7)?.parse::<usize>().ok()?;
    if length <= 1024 * 1024 || length > 32 * 1024 * 1024 {
        return None;
    }
    // Reserve the possible separator up front. No file handle exists until
    // the private ordered stream has reached its authenticated end marker.
    let mut data = Vec::with_capacity(length + 1);
    data.push(b'\n');
    for chunk in chunks {
        if chunk.is_empty() || chunk.len() > length + 1 - data.len() {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    if data.len() != length + 1 {
        return None;
    }
    publish(home_hex, header, data, grant)
}

fn publish(
    home_hex: &str,
    header: &str,
    data: Vec<u8>,
    grant: impl FnOnce() -> bool,
) -> Option<String> {
    if header.len() > 2048 {
        return None;
    }
    let fields: [&str; 9] = header.split('\n').collect::<Vec<_>>().try_into().ok()?;
    let [
        _,
        sid,
        root_id,
        sessions_id,
        id,
        target_id,
        before,
        length,
        hash,
    ] = fields;
    let body = &data[1..];
    let original: u64 = before.parse().ok()?;
    if !valid_session_id(id)
        || target_id.is_empty()
        || !body.ends_with(b"\n")
        || body.contains(&0)
        || length != body.len().to_string()
        || before != original.to_string()
        || hash != digest_base64(crate::directory::hash_bytes(body)?)
    {
        return None;
    }
    let (path, user) = home_and_user(Some(home_hex), home_hex, sid).ok()?;
    let chain = admission::pin_existing(&path, &user).ok()?;
    let root = chain.home();
    let creation = Creation::new(&user.sid).ok()?;
    let sessions = open_directory(&creation, root, "sessions", false).ok()?;
    chain.verify().ok()?;
    verify_sessions(root, root_id, &sessions, sessions_id, &user).ok()?;
    let target = creation
        .relative(
            &HomeOpen {
                access: READ_ONLY | APPEND_ONLY,
                share: SHARE_READ,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            &sessions,
            &ascii(&format!("{id}.jsonl")),
            false,
            REFUSED,
        )
        .ok()??;
    let verify = || -> Option<()> {
        chain.verify().ok()?;
        let parent = verify_sessions(root, root_id, &sessions, sessions_id, &user).ok()?;
        regular(&target).ok()?;
        private_acl(
            read_descriptor(&target).ok()?.1,
            &user,
            Some((&parent, false)),
        )
        .ok()?;
        Some(())
    };
    let mut file = borrowed_file(&target);
    let current = || {
        stamp(&target).ok().as_deref() == Some(target_id)
            && size(target.raw()).ok().and_then(|n| u64::try_from(n).ok()) == Some(original)
    };
    verify()?;
    if !current() {
        return None;
    }
    let mut last = [b'\n'];
    if original > 0 {
        file.seek(SeekFrom::End(-1)).ok()?;
        file.read_exact(&mut last).ok()?;
    }
    let add_lf = last[0] != b'\n';
    let length = original.checked_add(body.len() as u64 + u64::from(add_lf))?;
    if length > 9_007_199_254_740_991 || !grant() {
        return None;
    }
    verify()?;
    if !current() {
        return None;
    }
    // Use one contiguous write even after a missing LF. After the grant a
    // short write or failed sync is indeterminate and must never be replayed.
    let data = if add_lf { &data[..] } else { body };
    if file.write(data).ok()? != data.len() {
        return None;
    }
    file.sync_data().ok()?;
    verify()?;
    if size(target.raw()).ok()? != length as i64 {
        return None;
    }
    Some(format!(
        "{}\n{length}\n{}",
        stamp(&target).ok()?,
        u8::from(add_lf)
    ))
}
