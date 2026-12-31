//! A tool result is published by its metadata digest. Keep the old text in
//! place until the metadata switch; the new digest names a recoverable copy
//! if the process dies before the final rename.
use super::{
    admission,
    handles::*,
    journal,
    replace::{home_and_user, open_directory, private_acl, regular, stamp, verify_sessions},
    stage::{Stage, digest},
};
use crate::{directory::rename_home_entry, windows::*};

const REFUSED: &str = "Tool result publication refused";

fn require(ok: bool) -> Result<()> {
    ok.then_some(()).ok_or_else(|| REFUSED.into())
}

/// The private core has already parsed the metadata. Recompute the storage
/// key from its opaque tool ID and verify both digests on the staged handles.
#[allow(dead_code)]
pub fn publish_tool_result(
    home: &str,
    header: &str,
    tool_id: &str,
    content: &[u8],
    metadata: &[u8],
    grant: impl FnOnce() -> bool,
) -> u8 {
    publish(home, header, tool_id, content, metadata, grant).unwrap_or(b'X')
}

fn publish(
    home: &str,
    header: &str,
    tool_id: &str,
    content: &[u8],
    metadata: &[u8],
    grant: impl FnOnce() -> bool,
) -> Result<u8> {
    require(
        header.len() <= 2048
            && !tool_id.is_empty()
            && content.len() <= 5_000_000
            && (1..=1024 * 1024).contains(&metadata.len()),
    )?;
    let [
        kind,
        sid,
        root_id,
        sessions_id,
        id,
        parent_id,
        dir_id,
        key,
        text_id,
        meta_id,
        pending_id,
        length,
        hash,
        meta_hash,
    ]: [&str; 14] = header
        .split('\n')
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| REFUSED)?;
    require(
        kind == "tool-result-v1"
            && length == content.len().to_string()
            && key == &digest(&mut tool_id.as_bytes())?[..32]
            && hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            && (!dir_id.is_empty()
                || (text_id.is_empty() && meta_id.is_empty() && pending_id.is_empty()))
            && (!parent_id.is_empty() || dir_id.is_empty()),
    )?;
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let parent_acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
    let parent = journal::Folder::pin(&creation, &sessions, id, parent_id)?;
    parent.verify(&parent_acl, &user)?;
    let folder = open_directory(&creation, &parent.handle, "tool-results", dir_id.is_empty())?;
    let identity = admission::identity_key(admission::identity(&folder)?);
    require(dir_id.is_empty() || dir_id == identity)?;
    let text = ascii(&format!("{key}.txt"));
    let meta = ascii(&format!("{key}.json"));
    let pending = ascii(&format!("{key}.txt.{hash}.pending"));
    let verify = || -> Result<()> {
        chain.verify()?;
        let sessions_acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let parent_acl = parent.verify(&sessions_acl, &user)?;
        require(admission::identity_key(admission::identity(&folder)?) == identity)?;
        let acl = private_acl(
            admission::read(&folder)?.1,
            &user,
            Some((&parent_acl, true)),
        )?;
        for (leaf, expected) in [(&text, text_id), (&meta, meta_id), (&pending, pending_id)] {
            let options = HomeOpen {
                access: READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
                share: SHARE_ALL,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            };
            match creation.relative(&options, &folder, leaf, false, REFUSED)? {
                None => require(expected.is_empty())?,
                Some(file) => {
                    regular(&file)?;
                    private_acl(read_descriptor(&file)?.1, &user, Some((&acl, false)))?;
                    require(stamp(&file)? == expected)?;
                }
            }
        }
        Ok(())
    };
    verify()?;
    let mut body = Stage::prepare(&creation, &folder, content, hash)?;
    let mut info = Stage::prepare(&creation, &folder, metadata, meta_hash)?;
    verify()?;
    body.verify(&user.sid)?;
    info.verify(&user.sid)?;
    require(grant())?;
    verify()?;
    body.verify(&user.sid)?;
    info.verify(&user.sid)?;
    let status = |code| match Error::nt(REFUSED)(code).win32 {
        Some(32 | 33) => b'B',
        Some(5) => b'A',
        _ => b'F',
    };
    if let Err(code) = rename_home_entry(&body.handle, &folder, &pending, !pending_id.is_empty()) {
        return Ok(status(code));
    }
    // A previous interrupted commit may already refer to this exact digest.
    // Never discard its only surviving copy on metadata failure.
    body.remove = pending_id.is_empty();
    if let Err(code) = rename_home_entry(&info.handle, &folder, &meta, !meta_id.is_empty()) {
        return Ok(if body.remove { status(code) } else { b'F' });
    }
    info.remove = false;
    body.remove = false;
    // Metadata committed. Readers can recover by digest even on a sharing
    // violation. A reported failure here would replay an admitted write.
    let _ = rename_home_entry(&body.handle, &folder, &text, !text_id.is_empty());
    Ok(b'C')
}
