//! Manage the deletion marker and retire the session under one grant.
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

mod artifacts;
use artifacts::{Folder, Kind};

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
    // The original operation never grants authority over any directory.
    let targets = match (*version, tail) {
        ("session-delete-v1", []) => None,
        ("session-delete-v2", [checkpoint, data, journal, diff_root, diff, held_root, held]) => {
            require(!data.is_empty() || journal.is_empty())?;
            Some((
                *checkpoint,
                *data,
                *journal,
                *diff_root,
                *diff,
                *held_root,
                *held,
            ))
        }
        _ => return Err(REFUSED.into()),
    };
    require(valid_session_id(id) && id.len() + ".meta.json".len() <= 255)?;
    require((*id == SUGGESTIONS) == marker_id.is_empty())?;
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let container = |parent: &Handle, name: &str| {
        creation.relative(
            &HomeOpen {
                access: READ_ONLY | TRAVERSE,
                share: PINNED_SHARE,
                disposition: OPEN,
                directory: true,
                no_reparse: true,
            },
            parent,
            &ascii(name),
            true,
            REFUSED,
        )
    };
    let checkpoints = container(&sessions, ".checkpoints")?;
    let verify_container = |parent: &Handle,
                            name: &str,
                            dir: &Option<Handle>,
                            expected: &str,
                            acl: &RawAcl|
     -> Result<Option<RawAcl>> {
        if let Some(dir) = dir {
            require(admission::identity_key(admission::identity(dir)?) == expected)?;
            return private_acl(admission::read(dir)?.1, &user, Some((acl, true))).map(Some);
        }
        require(expected.is_empty() && container(parent, name)?.is_none())?;
        Ok(None)
    };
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
    let verify = || -> Result<(RawAcl, Option<RawAcl>)> {
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let checkpoint_acl = verify_container(
            &sessions,
            ".checkpoints",
            &checkpoints,
            checkpoints_id,
            &acl,
        )?;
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
        Ok((acl, checkpoint_acl))
    };
    let initial = verify()?;
    if let Some((checkpoint, data, journal, diff_key, diff, held_key, held)) = targets {
        let cache = container(root, "diff-cache")?;
        let safety = container(root, "safety-filter")?;
        // The caller supplies observations, never the names of objects to delete.
        let digest = digest(&mut id.as_bytes())?;
        let scopes = |(acl, checkpoint_acl)| -> Result<_> {
            let profile = super::replace::private(root, &user)?;
            let cache_acl = verify_container(root, "diff-cache", &cache, diff_key, &profile)?;
            let safety_acl = verify_container(root, "safety-filter", &safety, held_key, &profile)?;
            Ok([
                (cache.as_ref(), cache_acl, *id, diff, Kind::Diff),
                (safety.as_ref(), safety_acl, &digest[..32], held, Kind::Held),
                (
                    checkpoints.as_ref(),
                    checkpoint_acl,
                    *id,
                    checkpoint,
                    Kind::Checkpoints,
                ),
                (Some(&sessions), Some(acl), *id, data, Kind::Session),
            ])
        };
        let open_dir = |parent: Option<&Handle>, name: &str| match parent {
            Some(parent) => artifacts::open(&creation, parent, &ascii(name), true),
            None => Ok(None),
        };
        let mut pinned = Vec::new();
        for (parent, acl, name, revision, kind) in scopes(initial)? {
            let dir = open_dir(parent, name)?;
            require(dir.is_none() == revision.is_empty())?;
            pinned.push(match dir {
                Some(dir) => Some(Folder::pin(
                    &creation,
                    &user,
                    &acl.ok_or(REFUSED)?,
                    dir,
                    revision.to_owned(),
                    kind,
                    if kind == Kind::Session { journal } else { "" },
                )?),
                None => None,
            });
        }
        require(grant())?;
        for ((parent, acl, name, _, _), dir) in scopes(verify()?)?.into_iter().zip(&pinned) {
            if let Some(dir) = dir {
                dir.verify(&user, &acl.ok_or(REFUSED)?)?;
            } else {
                require(open_dir(parent, name)?.is_none())?;
            }
        }
        for dir in pinned.into_iter().flatten() {
            dir.discard_tree()?;
        }
    } else {
        require(grant())?;
        verify()?;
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
    let data = dir.join(id);
    let journal = data.join(super::journal::NAME);
    let cache = dir.parent().unwrap().join("diff-cache");
    let safety = dir.parent().unwrap().join("safety-filter");
    let diff = cache.join(id);
    let held = safety.join("ae4b042ea881d55969eaf191c5bb18ca");
    let record = held.join(format!("{id}.json"));
    let key_of = |path: &std::path::Path| {
        if !path.exists() {
            return String::new();
        }
        admission::identity_key(admission::identity(&open(path)).unwrap())
    };
    let current = || {
        format!(
            "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            request().replacen("session-delete-v1", "session-delete-v2", 1),
            version(&folder),
            version(&data),
            version(&journal),
            key_of(&cache),
            version(&diff),
            key_of(&safety),
            version(&held)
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
    let before_artifacts = current();
    for path in [&data, &cache, &safety, &held, &diff] {
        fs::create_dir(path)?;
    }
    fs::write(&record, b"held")?;
    fs::write(diff.join("tool_1.json"), b"diff")?;
    fs::write(&journal, b"progress")?;
    fs::write(data.join("original.damaged-jsonl.2"), b"saved")?;
    let output = data.join("tool-output");
    let results = data.join("tool-results");
    let truncated = data.join("truncated");
    for path in [&output, &results, &truncated] {
        fs::create_dir(path)?;
    }
    fs::write(
        output.join(format!("{}-{id}.bin", "a".repeat(64))),
        b"capture",
    )?;
    let result = results.join(format!("{}.txt", "a".repeat(32)));
    fs::write(&result, b"output")?;
    fs::write(
        truncated.join(format!("compact-1-msg-1-1234-{id}.txt")),
        b"full",
    )?;
    assert_eq!(
        replace_configuration(home, &before_artifacts, invalid),
        b'X'
    );
    let sibling = safety.join("11111111111111111111111111111111");
    fs::create_dir(&sibling)?;
    fs::write(sibling.join("other"), b"unrelated")?;
    let substituted = current().replace(&version(&held), &version(&sibling));
    assert_eq!(replace_configuration(home, &substituted, invalid), b'X');
    crate::faults::link_fixture_entry(&result, &link)?;
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    crate::faults::unlink_fixture_entry(&link)?;
    let stale = current();
    crate::faults::move_fixture_entry(&journal, &dir.join("old-progress"))?;
    fs::write(&journal, b"revised")?;
    assert_eq!(replace_configuration(home, &stale, invalid), b'X');
    let unrecognized = results.join("other");
    assert_eq!(
        replace_configuration(home, &current(), || {
            fs::write(&unrecognized, b"late").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    crate::faults::unlink_fixture_entry(&unrecognized)?;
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
    // A failed save leaves the only answer in the journal. The next turn
    // moves it aside; deletion must still own both generations.
    let admits = || {
        let mut reached = false;
        assert_eq!(
            replace_configuration(home, &current(), || {
                reached = true;
                false
            }),
            b'X'
        );
        reached
    };
    assert!(admits());
    let aside = format!(
        "journal-aside-v1\n{proof}\n{id}\n{}\n{}\n{}",
        key_of(&data),
        version(&journal),
        version(&transcript)
    );
    assert!(super::journal::settle_journal(home, &aside, |_, _| panic!(
        "aside has no comparison"
    )));
    let previous = data.join(super::journal::PREVIOUS);
    assert_eq!(fs::read(&previous)?, b"revised");
    assert!(admits());
    fs::write(&journal, b"next")?;
    assert!(admits());

    let user = Identity::current().unwrap();
    let creation = Creation::new(&user.sid).unwrap();
    let interrupted = |parent: &std::path::Path| {
        let mut stage = Stage::prepare(
            &creation,
            &open(parent),
            BODY,
            &digest(&mut &BODY[..]).unwrap(),
        )
        .unwrap();
        // A live writer still holds its exclusive staging handle.
        assert_eq!(replace_configuration(home, &current(), invalid), b'X');
        stage.remove = false;
        drop(stage);
        assert!(admits());
    };
    interrupted(&folder);
    interrupted(&results);
    use super::stage::StageKind;
    for (kind, parent) in [
        (StageKind::Journal, &data),
        (StageKind::Session, &data),
        (StageKind::Archive, &folder),
    ] {
        let tmp = kind.create(&creation, &open(parent), false).unwrap();
        write_all(tmp.raw(), b"partial").unwrap();
        assert_eq!(replace_configuration(home, &current(), invalid), b'X');
        drop(tmp);
        assert!(admits());
    }

    // Safety-filter writes use the feature namespace's stagedName on the host.
    let held_tmp =
        held.join("12345678-1234-4abc-8abc-123456789abc.json.1234567890abcdef1234567890abcdef.tmp");
    fs::write(&held_tmp, b"interrupted")?;
    assert!(admits());
    let old_record = "12345678-1234-1abc-8abc-123456789abc.json";
    let old_stage = held.join(format!("{old_record}.1234567890abcdef1234567890abcdef.tmp"));
    fs::write(&old_stage, b"update")?;
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    fs::write(held.join(old_record), b"legacy")?;
    assert!(admits());
    for file in [&previous, &held_tmp, &old_stage] {
        crate::faults::link_fixture_entry(file, &link)?;
        assert_eq!(replace_configuration(home, &current(), invalid), b'X');
        crate::faults::unlink_fixture_entry(&link)?;
    }
    let lock = folder.join("1.jsonl.lock");
    fs::create_dir(&lock)?;
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    assert!(lock.is_dir());
    crate::faults::remove_fixture_directory(&lock)?;
    let foreign = StageKind::Archive
        .create(&creation, &open(&data), false)
        .unwrap();
    drop(foreign);
    assert_eq!(replace_configuration(home, &current(), invalid), b'X');
    let wrong = fs::read_dir(&data)?
        .map(|e| e.unwrap().path())
        .find(|p| StageKind::Archive.matches(p.file_name().unwrap().to_str().unwrap()))
        .unwrap();
    crate::faults::unlink_fixture_entry(&wrong)?;
    for unknown in [
        // Correct notation but the ordinary inherited ACL is not a native stage.
        data.join(".session.1234567812344abc8abc123456789abc.tmp"),
        data.join(".session.bad.tmp"),
        held.join("12345678-1234-4abc-8abc-123456789abc.json.0123.tmp"),
        held.join("unknown.json.1234567890abcdef1234567890abcdef.tmp"),
    ] {
        fs::write(&unknown, b"preserve")?;
        assert_eq!(replace_configuration(home, &current(), invalid), b'X');
        assert_eq!(fs::read(&unknown)?, b"preserve");
        crate::faults::unlink_fixture_entry(&unknown)?;
    }
    assert_eq!(fs::read(&previous)?, b"revised");

    assert_eq!(fs::read(&record)?, b"held");
    assert_eq!(fs::read(&journal)?, b"next");
    assert_eq!(fs::read(&result)?, b"output");
    assert_eq!(fs::read(diff.join("tool_1.json"))?, b"diff");
    assert_eq!(fs::read(&transcript)?, b"original");
    assert_eq!(
        replace_configuration(home, &current(), || {
            assert!(fs::write(&record, b"changed").is_err());
            assert!(fs::write(&journal, b"changed").is_err());
            assert!(fs::write(&previous, b"changed").is_err());
            assert!(fs::write(&held_tmp, b"changed").is_err());
            assert!(fs::write(&snapshot, b"overwritten").is_err());
            assert!(crate::faults::move_fixture_entry(&folder, &moved).is_err());
            assert!(fs::write(&marker, b"null\n").is_err());
            assert!(crate::faults::move_fixture_entry(&transcript, &dir.join("moved")).is_err());
            true
        }),
        b'C'
    );
    assert!(!folder.exists() && !transfer.exists() && !metadata.exists() && !transcript.exists());
    assert!(!diff.exists() && !held.exists() && !data.exists());
    assert_eq!(fs::read(sibling.join("other"))?, b"unrelated");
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
