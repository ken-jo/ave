//! Remove only the three fixed session leaves under one revocable grant.
//! A surviving transcript is the recovery signal for an interrupted deletion.
use super::{
    admission,
    descriptor::RawAcl,
    handles::*,
    replace::{
        home_and_user, open_directory, private_acl, regular, stamp, valid_session_id,
        verify_sessions,
    },
};
use crate::{directory::discard_home_entry, windows::*};

const REFUSED: &str = "Session deletion refused";
// The sole host-owned conversation recreated immediately after clearing.
const SUGGESTIONS: &str = "5a660e57-0000-4000-8000-000000000001";

fn require(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(REFUSED.into()) }
}

pub(super) fn retire_session(
    home: &str,
    message: &str,
    grant: impl FnOnce() -> bool,
) -> Result<u8> {
    require(message.len() <= 2048 && message.is_ascii())?;
    let fields = message.split('\n').collect::<Vec<_>>();
    let [
        "session-delete-v1",
        sid,
        root_id,
        sessions_id,
        id,
        marker_id,
        checkpoints_id,
        transfer_id,
        metadata_id,
        transcript_id,
    ] = fields.as_slice()
    else {
        return Err(REFUSED.into());
    };
    require(valid_session_id(id) && id.len() + ".meta.json".len() <= 255)?;
    require((*id == SUGGESTIONS) == marker_id.is_empty())?;
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let open_checkpoints = || {
        creation.relative(
            &HomeOpen {
                access: READ_ONLY | TRAVERSE,
                share: PINNED_SHARE,
                disposition: OPEN,
                directory: true,
                no_reparse: true,
            },
            &sessions,
            &ascii(".checkpoints"),
            true,
            REFUSED,
        )
    };
    let checkpoints = open_checkpoints()?;
    require(checkpoints.is_none() == checkpoints_id.is_empty())?;
    let open = |parent: Option<&Handle>, suffix: &str| -> Result<Option<Handle>> {
        let Some(parent) = parent else {
            return Ok(None);
        };
        let marker = suffix == ".deleted";
        let name = if marker {
            format!(".{id}.deleted")
        } else {
            format!("{id}{suffix}")
        };
        creation.relative(
            &HomeOpen {
                access: if marker {
                    READ_ONLY
                } else {
                    READ_ONLY | DELETE
                },
                share: SHARE_READ,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            parent,
            &ascii(&name),
            false,
            REFUSED,
        )
    };
    let parent = Some(&sessions);
    let marker = open(parent, ".deleted")?;
    let transfer = open(checkpoints.as_ref(), ".transfer")?;
    let metadata = open(parent, ".meta.json")?;
    let transcript = open(parent, ".jsonl")?;
    let verify = || -> Result<()> {
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let checkpoint_acl = if let Some(dir) = &checkpoints {
            require(admission::identity_key(admission::identity(dir)?) == *checkpoints_id)?;
            Some(private_acl(
                admission::read(dir)?.1,
                &user,
                Some((&acl, true)),
            )?)
        } else {
            require(open_checkpoints()?.is_none())?;
            None
        };
        let check = |file: &Option<Handle>,
                     expected: &str,
                     suffix: &str,
                     parent_acl: Option<&RawAcl>|
         -> Result<()> {
            let Some(file) = file else {
                let dir = if suffix == ".transfer" {
                    checkpoints.as_ref()
                } else {
                    parent
                };
                return require(expected.is_empty() && open(dir, suffix)?.is_none());
            };
            regular(file)?;
            private_acl(
                read_descriptor(file)?.1,
                &user,
                Some((parent_acl.ok_or(REFUSED)?, false)),
            )?;
            require(stamp(file)? == expected)
        };
        check(&marker, marker_id, ".deleted", Some(&acl))?;
        if let Some(file) = &marker {
            require(size(file.raw()).map_err(Error::system(REFUSED))? == 5)?;
            let mut bytes = [0; 5];
            seek(file.raw(), 0).map_err(Error::system(REFUSED))?;
            read_exact(file.raw(), &mut bytes).map_err(Error::system(REFUSED))?;
            require(&bytes == b"true\n")?;
        }
        check(&transfer, transfer_id, ".transfer", checkpoint_acl.as_ref())?;
        check(&metadata, metadata_id, ".meta.json", Some(&acl))?;
        check(&transcript, transcript_id, ".jsonl", Some(&acl))
    };
    verify()?;
    require(grant())?;
    verify()?;
    // Stop at the first failure. Never advance the transcript commit point
    // while another observed leaf is still awaiting removal.
    for file in [transfer, metadata, transcript].into_iter().flatten() {
        require(discard_home_entry(&file))?;
    }
    Ok(b'C')
}

#[cfg(test)]
pub(super) fn exercise(home: &str, dir: &std::path::Path, proof: &str) -> std::io::Result<()> {
    use super::replace::replace_configuration;
    use std::{fs, os::windows::ffi::OsStrExt};
    let id = "11223344-1234-1234-1234-123456789abc";
    let checkpoints = dir.join(".checkpoints");
    let transcript = dir.join(format!("{id}.jsonl"));
    let metadata = dir.join(format!("{id}.meta.json"));
    let marker = dir.join(format!(".{id}.deleted"));
    let transfer = checkpoints.join(format!("{id}.transfer"));
    let open = |path: &std::path::Path| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            READ_ONLY,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap()
    };
    let version = |path: &std::path::Path| {
        if path.exists() {
            stamp(&open(path)).unwrap()
        } else {
            String::new()
        }
    };
    let key = admission::identity_key(admission::identity(&open(&checkpoints)).unwrap());
    let request = || {
        format!(
            "session-delete-v1\n{proof}\n{id}\n{}\n{key}\n{}\n{}\n{}",
            version(&marker),
            version(&transfer),
            version(&metadata),
            version(&transcript)
        )
    };
    let invalid = || panic!("unverified delete");
    fs::write(&transcript, b"original")?;
    fs::write(&transfer, b"evidence")?;
    assert_eq!(replace_configuration(home, &request(), invalid), b'X');
    fs::write(&marker, b"null\n")?;
    assert_eq!(replace_configuration(home, &request(), invalid), b'X');
    fs::write(&marker, b"true\n")?;
    assert_eq!(
        replace_configuration(home, &request(), || {
            fs::write(&metadata, b"appeared").unwrap();
            true
        }),
        b'X'
    );
    let stale = request();
    crate::faults::move_fixture_entry(&metadata, &dir.join("old-meta"))?;
    fs::write(&metadata, b"replaced")?;
    for bad in [
        stale,
        request().replace(id, "../other"),
        request().replace(&key, "old"),
        format!("{}\nextra", request()),
    ] {
        assert_eq!(replace_configuration(home, &bad, invalid), b'X');
    }
    assert_eq!(replace_configuration(home, &request(), || false), b'X');
    assert_eq!(fs::read(&transfer)?, b"evidence");
    assert_eq!(fs::read(&metadata)?, b"replaced");
    assert_eq!(fs::read(&transcript)?, b"original");
    assert_eq!(
        replace_configuration(home, &request(), || {
            assert!(fs::write(&marker, b"null\n").is_err());
            assert!(crate::faults::move_fixture_entry(&transcript, &dir.join("moved")).is_err());
            true
        }),
        b'C'
    );
    assert!(!transfer.exists() && !metadata.exists() && !transcript.exists());
    assert_eq!(fs::read(&marker)?, b"true\n");
    assert_eq!(replace_configuration(home, &request(), || true), b'C');
    fs::write(&transcript, b"saved")?;
    crate::faults::link_fixture_entry(&transcript, &metadata)?;
    assert_eq!(replace_configuration(home, &request(), invalid), b'X');
    assert_eq!(fs::read(&transcript)?, b"saved");
    let suggestions = dir.join(format!("{SUGGESTIONS}.jsonl"));
    fs::write(&suggestions, b"temporary")?;
    let clear = format!(
        "session-delete-v1\n{proof}\n{SUGGESTIONS}\n\n{key}\n\n\n{}",
        version(&suggestions)
    );
    assert_eq!(replace_configuration(home, &clear, || true), b'C');
    assert!(!suggestions.exists());
    Ok(())
}
