//! Manage the deletion marker and remove the fixed session leaves and snapshots.
//! A surviving transcript is the recovery signal for an interrupted deletion.
use super::{
    admission,
    descriptor::RawAcl,
    handles::*,
    identity::Identity,
    replace::{
        SessionDataOwner, home_and_user, open_directory, private_acl, regular, stamp,
        valid_session_id, verify_sessions,
    },
    stage::{Stage, digest},
};
use crate::{
    directory::{discard_home_entry, rename_home_entry},
    windows::*,
};

const REFUSED: &str = "Session deletion refused";
// The sole host-owned conversation recreated immediately after clearing.
const SUGGESTIONS: &str = "5a660e57-0000-4000-8000-000000000001";

fn require(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(REFUSED.into()) }
}

const BODY: &[u8; 5] = b"true\n";
// FILE_APPEND_DATA lets the owner flush the marker without overwrite access.
const APPEND: u32 = 4;

fn verify_marker(file: &Handle) -> Result<()> {
    require(size(file.raw()).map_err(Error::system(REFUSED))? == BODY.len() as i64)?;
    let mut bytes = [0; BODY.len()];
    seek(file.raw(), 0).map_err(Error::system(REFUSED))?;
    read_exact(file.raw(), &mut bytes).map_err(Error::system(REFUSED))?;
    require(&bytes == BODY)
}

/// Publish the deletion intent before cleanup, or retire precisely the intent
/// observed by recovery or the schedule queue. No input controls a file name,
/// marker content, or the choice of a replacement destination.
pub(super) fn update_marker(home: &str, message: &str, grant: impl FnOnce() -> bool) -> Result<u8> {
    require(message.len() <= 2048 && message.is_ascii())?;
    let [
        _,
        sid,
        root_id,
        sessions_id,
        id,
        operation,
        marker_id,
        transcript_id,
    ]: [&str; 8] = message
        .split('\n')
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| REFUSED)?;
    require(valid_session_id(id) && id != SUGGESTIONS && id.len() + ".meta.json".len() <= 255)?;
    let clear = match operation {
        "mark" => false,
        "clear" if !marker_id.is_empty() => true,
        _ => return Err(REFUSED.into()),
    };
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let marker_name = ascii(&format!(".{id}.deleted"));
    let transcript_name = ascii(&format!("{id}.jsonl"));
    let open = |name: &[u16], access| {
        creation.relative(
            &HomeOpen {
                access: READ_ONLY | access,
                share: SHARE_READ,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            &sessions,
            name,
            false,
            REFUSED,
        )
    };
    let marker = open(&marker_name, if clear { DELETE } else { APPEND })?;
    let transcript = open(&transcript_name, 0)?;
    let owner = SessionDataOwner::default();
    let verify = || -> Result<()> {
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        for (file, expected, name) in [
            (&marker, marker_id, &marker_name),
            (&transcript, transcript_id, &transcript_name),
        ] {
            if let Some(file) = file {
                if name == &transcript_name {
                    owner.verify(file, &user, &acl)?;
                } else {
                    regular(file)?;
                    private_acl(read_descriptor(file)?.1, &user, Some((&acl, false)))?;
                }
                require(stamp(file)? == expected)?;
            } else {
                require(expected.is_empty() && open(name, 0)?.is_none())?;
            }
        }
        if let Some(file) = &marker {
            verify_marker(file)?;
        }
        Ok(())
    };
    verify()?;
    if let Some(file) = &marker {
        require(grant())?;
        verify()?;
        if clear {
            require(discard_home_entry(file))?;
        } else {
            flush(file.raw()).map_err(Error::system(REFUSED))?;
        }
    } else {
        let mut stage = Stage::prepare(&creation, &sessions, BODY, &digest(&mut &BODY[..])?)?;
        stage.verify(&user.sid)?;
        verify()?;
        require(grant())?;
        stage.verify(&user.sid)?;
        verify()?;
        rename_home_entry(&stage.handle, &sessions, &marker_name, false)
            .map_err(Error::nt(REFUSED))?;
        stage.remove = false;
    }
    Ok(b'C')
}

// A session checkpoint folder is flat. Never recurse into an unexpected
// directory, follow links, or treat an arbitrary file as a snapshot.
fn pin_checkpoint(creation: &Creation, folder: &Handle, name: &[u16]) -> Result<Handle> {
    let leaf = String::from_utf16(name).map_err(|_| REFUSED)?;
    require(
        leaf == "history-pending.json"
            || leaf.strip_suffix(".jsonl").is_some_and(|number| {
                number.parse::<u64>().is_ok_and(|n| {
                    (1..=9_007_199_254_740_991).contains(&n) && n.to_string() == number
                })
            }),
    )?;
    creation
        .relative(
            &HomeOpen {
                access: READ_ONLY | DELETE,
                share: SHARE_READ,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            folder,
            name,
            false,
            REFUSED,
        )?
        .ok_or_else(|| REFUSED.into())
}

fn checkpoint_stamp(file: &Handle, user: &Identity, parent: &RawAcl) -> Result<String> {
    regular(file)?;
    private_acl(read_descriptor(file)?.1, user, Some((parent, false)))?;
    stamp(file)
}

pub(super) fn retire_session(
    home: &str,
    message: &str,
    grant: impl FnOnce() -> bool,
) -> Result<u8> {
    require(message.len() <= 2048 && message.is_ascii())?;
    let fields = message.split('\n').collect::<Vec<_>>();
    let [
        version,
        sid,
        root_id,
        sessions_id,
        id,
        marker_id,
        checkpoints_id,
        transfer_id,
        metadata_id,
        transcript_id,
        tail @ ..,
    ] = fields.as_slice()
    else {
        return Err(REFUSED.into());
    };
    // The original operation never grants authority over a checkpoint folder.
    let folder_id = match (*version, tail) {
        ("session-delete-v1", []) => None,
        ("session-delete-v2", [value]) => Some(*value),
        _ => return Err(REFUSED.into()),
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
    let open_folder = || {
        let (Some(parent), Some(_)) = (&checkpoints, folder_id) else {
            return Ok(None);
        };
        creation.relative(
            &HomeOpen {
                access: READ_ONLY | TRAVERSE | DELETE,
                share: SHARE_READ,
                disposition: OPEN,
                directory: true,
                no_reparse: true,
            },
            parent,
            &ascii(id),
            true,
            REFUSED,
        )
    };
    let folder = open_folder()?;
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
                    READ_ONLY | APPEND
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
    let owner = SessionDataOwner::default();
    let metadata_owner = SessionDataOwner::default();
    let verify = || -> Result<Option<RawAcl>> {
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
            let verified_parent = parent_acl.ok_or(REFUSED)?;
            if suffix == ".jsonl" {
                owner.verify(file, &user, verified_parent)?;
            } else if suffix == ".meta.json" {
                metadata_owner.verify(file, &user, verified_parent)?;
            } else {
                regular(file)?;
                private_acl(
                    read_descriptor(file)?.1,
                    &user,
                    Some((verified_parent, false)),
                )?;
            }
            require(stamp(file)? == expected)
        };
        check(&marker, marker_id, ".deleted", Some(&acl))?;
        if let Some(file) = &marker {
            verify_marker(file)?;
        }
        check(&transfer, transfer_id, ".transfer", checkpoint_acl.as_ref())?;
        check(&metadata, metadata_id, ".meta.json", Some(&acl))?;
        check(&transcript, transcript_id, ".jsonl", Some(&acl))?;
        if let Some(dir) = &folder {
            require(stamp(dir)? == folder_id.ok_or(REFUSED)?)?;
            let acl = checkpoint_acl.as_ref().ok_or(REFUSED)?;
            return private_acl(admission::read(dir)?.1, &user, Some((acl, true))).map(Some);
        }
        require(folder_id.is_none_or(str::is_empty) && open_folder()?.is_none())?;
        Ok(None)
    };
    let mut snapshots = Vec::new();
    if let Some(acl) = verify()? {
        let dir = folder.as_ref().ok_or(REFUSED)?;
        for name in entries(dir)? {
            let file = pin_checkpoint(&creation, dir, &name)?;
            let identity = checkpoint_stamp(&file, &user, &acl)?;
            snapshots.push((file, identity));
        }
    }
    require(grant())?;
    if let Some(acl) = verify()? {
        let dir = folder.as_ref().ok_or(REFUSED)?;
        // All observed files remain pinned. An addition must also veto the
        // operation before any snapshot is retired.
        require(entries(dir)?.len() == snapshots.len())?;
        for (file, identity) in &snapshots {
            require(checkpoint_stamp(file, &user, &acl)? == *identity)?;
        }
        for (file, _) in snapshots {
            require(discard_home_entry(&file))?;
        }
        require(discard_home_entry(dir))?;
    }
    // Stop at the first failure. Never advance the transcript commit point
    // while another observed leaf is still awaiting removal.
    for file in [transfer, metadata, transcript].into_iter().flatten() {
        require(discard_home_entry(&file))?;
    }
    if let Some(file) = marker {
        flush(file.raw()).map_err(Error::system(REFUSED))?;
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
    let update = |operation: &str| {
        format!(
            "session-marker-v1\n{proof}\n{id}\n{operation}\n{}\n{}",
            version(&marker),
            version(&transcript)
        )
    };
    assert_eq!(replace_configuration(home, &update("clear"), invalid), b'X');
    assert_eq!(replace_configuration(home, &update("mark"), invalid), b'X');
    assert_eq!(fs::read(&marker)?, b"null\n");
    crate::faults::move_fixture_entry(&marker, &dir.join("invalid-marker"))?;
    let mark = update("mark");
    assert_eq!(replace_configuration(home, &mark, || false), b'X');
    assert!(!marker.exists());
    assert_eq!(replace_configuration(home, &update("clear"), invalid), b'X');
    assert_eq!(replace_configuration(home, &mark, || true), b'C');
    assert_eq!(fs::read(&marker)?, b"true\n");
    assert_eq!(replace_configuration(home, &mark, invalid), b'X');
    assert_eq!(replace_configuration(home, &update("mark"), || true), b'C');
    let clear = update("clear");
    assert_eq!(replace_configuration(home, &clear, || false), b'X');
    assert_eq!(fs::read(&marker)?, b"true\n");
    assert_eq!(replace_configuration(home, &clear, || true), b'C');
    assert!(!marker.exists());
    assert_eq!(replace_configuration(home, &update("mark"), || true), b'C');
    assert_eq!(replace_configuration(home, &clear, invalid), b'X');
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
    let folder = checkpoints.join(id);
    let snapshot = folder.join("1.jsonl");
    let pending = folder.join("history-pending.json");
    let current = || {
        format!(
            "{}\n{}",
            request().replacen("session-delete-v1", "session-delete-v2", 1),
            version(&folder)
        )
    };
    let absent = current();
    fs::create_dir(&folder)?;
    fs::write(&snapshot, b"history")?;
    fs::write(&pending, b"recovery")?;
    assert_eq!(replace_configuration(home, &absent, invalid), b'X');
    let old = current();
    let moved = checkpoints.join("unrelated");
    crate::faults::move_fixture_entry(&folder, &moved)?;
    fs::create_dir(&folder)?;
    assert_eq!(replace_configuration(home, &old, invalid), b'X');
    crate::faults::remove_fixture_directory(&folder)?;
    crate::faults::move_fixture_entry(&moved, &folder)?;
    let link = dir.join("other-history");
    crate::faults::link_fixture_entry(&snapshot, &link)?;
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    crate::faults::unlink_fixture_entry(&link)?;
    let unknown = folder.join("keep");
    fs::write(&unknown, b"unknown")?;
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    crate::faults::unlink_fixture_entry(&unknown)?;
    let nested = folder.join("3.jsonl");
    fs::create_dir(&nested)?;
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    crate::faults::remove_fixture_directory(&nested)?;
    assert_eq!(replace_configuration(home, &current(), || false), b'X');
    let late = folder.join("2.jsonl");
    assert_eq!(
        replace_configuration(home, &current(), || {
            fs::write(&late, b"new").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&snapshot)?, b"history");
    assert_eq!(fs::read(&pending)?, b"recovery");
    assert_eq!(fs::read(&late)?, b"new");
    assert_eq!(fs::read(&transcript)?, b"original");
    assert_eq!(
        replace_configuration(home, &current(), || {
            assert!(fs::write(&snapshot, b"overwritten").is_err());
            assert!(crate::faults::move_fixture_entry(&folder, &moved).is_err());
            assert!(fs::write(&marker, b"null\n").is_err());
            assert!(crate::faults::move_fixture_entry(&transcript, &dir.join("moved")).is_err());
            true
        }),
        b'C'
    );
    assert!(!folder.exists() && !transfer.exists() && !metadata.exists() && !transcript.exists());
    assert_eq!(fs::read(&marker)?, b"true\n");
    assert_eq!(replace_configuration(home, &current(), || true), b'C');
    // A legacy request must not acquire the new directory capability.
    fs::create_dir(&folder)?;
    fs::write(&snapshot, b"later")?;
    assert_eq!(replace_configuration(home, &request(), || true), b'C');
    assert_eq!(fs::read(&snapshot)?, b"later");
    let prune = update("clear");
    assert_eq!(
        replace_configuration(home, &prune, || {
            fs::write(&transcript, b"saved").unwrap();
            true
        }),
        b'X'
    );
    assert!(marker.exists());
    assert_eq!(replace_configuration(home, &update("clear"), || true), b'C');
    assert!(!marker.exists());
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
