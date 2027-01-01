//! A checkpoint may acquire a second name for a live transcript. Pin both
//! parents and the original across the grant. Never replace an existing name.
use super::{
    admission, checkpoint_retirement,
    handles::*,
    recovery::unique_suffix,
    replace::{
        SessionDataOwner, home_and_user, open_directory, private_acl, regular, stamp,
        valid_session_id, verify_sessions,
    },
};
use crate::{
    directory::{delete_on_close, discard_home_entry, link_home_entry, move_home_entry},
    windows::*,
};
use std::time::{Duration, Instant};

const REFUSED: &str = "Archive transaction refused";
const APPEND: u32 = 4; // FlushFileBuffers requires a writable handle, never FILE_WRITE_DATA.
const MAX: u64 = 9_007_199_254_740_991;

fn require(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(REFUSED.into()) }
}

fn natural(s: &str) -> Result<u64> {
    let n = s.parse::<u64>().map_err(|_| REFUSED)?;
    require(n <= MAX && n.to_string() == s)?;
    Ok(n)
}

fn unsupported(status: i32) -> bool {
    // NOT_IMPLEMENTED, INVALID_DEVICE_REQUEST, NOT_SUPPORTED, NOT_SAME_DEVICE.
    // Neither access denied nor a sharing violation is an invitation to copy.
    matches!(
        status as u32,
        0xc0000002 | 0xc0000010 | 0xc00000bb | 0xc00000d4
    )
}

pub fn archive_session(
    home: &str,
    message: &str,
    deadline: Instant,
    grant: impl FnOnce() -> bool,
) -> Option<&'static str> {
    archive(home, message, deadline, grant).ok()
}

fn archive(
    home: &str,
    message: &str,
    deadline: Instant,
    grant: impl FnOnce() -> bool,
) -> Result<&'static str> {
    require(message.len() <= 2048 && message.is_ascii())?;
    let fields = message.split('\n').collect::<Vec<_>>();
    let [
        "archive-v1",
        sid,
        root_id,
        sessions_id,
        id,
        checkpoints_id,
        folder_id,
        kind,
        number,
        source_id,
        length,
        marker_id,
        proof @ ..,
    ] = fields.as_slice()
    else {
        return Err(REFUSED.into());
    };
    require(valid_session_id(id) && natural(number)? > 0 && !source_id.is_empty())?;
    let bytes = natural(length)?;
    let copy = *kind == "copy";
    let rollback = *kind == "rollback";
    require(copy || rollback || *kind == "link")?;
    let until = deadline.min(Instant::now() + Duration::from_secs(if copy { 105 } else { 15 }));
    let expected = if copy {
        require(proof.is_empty() && marker_id.is_empty())?;
        None
    } else {
        require(!marker_id.is_empty() && proof.len() == 6 && natural(proof[2])? < bytes)?;
        Some(checkpoint_retirement::marker(number, proof)?)
    };
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let checkpoints = open_directory(&creation, &sessions, ".checkpoints", false)?;
    let folder = open_directory(&creation, &checkpoints, id, false)?;
    let leaf = ascii(&format!("{number}.jsonl"));
    let open = |dir, name: &[u16], access, share| {
        creation.relative(
            &HomeOpen {
                access,
                share,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            dir,
            name,
            false,
            REFUSED,
        )
    };
    let marker = if let Some(expected) = expected {
        let entry = open(
            &checkpoints,
            &ascii(&format!("{id}.transfer")),
            READ_ONLY,
            SHARE_READ,
        )?
        .ok_or(REFUSED)?;
        regular(&entry)?;
        require(
            stamp(&entry)? == *marker_id && size(entry.raw()).ok() == Some(expected.len() as i64),
        )?;
        let mut data = vec![0; expected.len()];
        read_exact(entry.raw(), &mut data).map_err(Error::system(REFUSED))?;
        require(data == expected.as_bytes())?;
        Some(entry)
    } else {
        None
    };
    // For rollback, the handle that denies rename/write sharing must name the
    // checkpoint itself. Removing the transcript handle would destroy the live name.
    let snapshot = if rollback {
        Some(open(&folder, &leaf, READ_ONLY | DELETE, SHARE_READ)?.ok_or(REFUSED)?)
    } else {
        None
    };
    let (access, share) = if rollback {
        (READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE, SHARE_ALL)
    } else if copy {
        (READ_ONLY, SHARE_READ)
    } else {
        (READ_ONLY | APPEND | DELETE, SHARE_READ)
    };
    let source = open(&sessions, &ascii(&format!("{id}.jsonl")), access, share)?.ok_or(REFUSED)?;
    let owner = SessionDataOwner::default();
    let verify = || -> Result<()> {
        require(Instant::now() < until)?;
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let outer = private_acl(admission::read(&checkpoints)?.1, &user, Some((&acl, true)))?;
        private_acl(admission::read(&folder)?.1, &user, Some((&outer, true)))?;
        require(admission::identity_key(admission::identity(&checkpoints)?) == *checkpoints_id)?;
        require(admission::identity_key(admission::identity(&folder)?) == *folder_id)?;
        if let Some(entry) = &marker {
            regular(entry)?;
            require(stamp(entry)? == *marker_id)?;
            private_acl(read_descriptor(entry)?.1, &user, Some((&outer, false)))?;
        }
        require(stamp(&source)? == *source_id && size(source.raw()).ok() == Some(bytes as i64))?;
        if let Some(link) = &snapshot {
            // Two existing names always require the original, stricter proof.
            private_acl(read_descriptor(&source)?.1, &user, Some((&acl, false)))?;
            for entry in [&source, link] {
                let info = legacy(entry.raw()).map_err(Error::system(REFUSED))?;
                require(
                    info.attributes & (DIRECTORY | REPARSE) == 0
                        && info.links == 2
                        && stamp(entry)? == *source_id,
                )?;
            }
        } else {
            owner.verify(&source, &user, &acl)?;
            require(open(&folder, &leaf, READ_ATTRIBUTES | SYNCHRONIZE, SHARE_ALL)?.is_none())?;
        }
        Ok(())
    };
    verify()?;
    if copy {
        let tmp = ascii(&format!(".archive.{}.tmp", unique_suffix()?));
        let stage = creation.private_stage(&folder, &tmp, false, REFUSED)?;
        let prepare = || -> Result<()> {
            require(delete_on_close(&stage, true))?;
            let mut buffer = vec![0; 1024 * 1024];
            let mut left = bytes;
            while left != 0 {
                require(Instant::now() < until)?;
                let n = left.min(buffer.len() as u64) as usize;
                read_exact(source.raw(), &mut buffer[..n]).map_err(Error::system(REFUSED))?;
                write_all(stage.raw(), &buffer[..n]).map_err(Error::system(REFUSED))?;
                left -= n as u64;
            }
            flush(stage.raw()).map_err(Error::system(REFUSED))?;
            verify()?;
            require(grant())?;
            verify()?;
            private_acl(read_descriptor(&stage)?.1, &user, None)?;
            require(size(stage.raw()).ok() == Some(bytes as i64))?;
            // NTFS discounts pending deletions in the link count. Verify the
            // sole link after disarming deletion, still under exclusive open.
            require(delete_on_close(&stage, false))?;
            regular(&stage)?;
            move_home_entry(&stage, &folder, &leaf).map_err(Error::nt(REFUSED))
        };
        if prepare().is_err() {
            // Keep delete-on-close armed on denied grants, I/O failures and
            // lost peers, including a failure after clearing it for rename.
            require(delete_on_close(&stage, true) || discard_home_entry(&stage))?;
            return Err(REFUSED.into());
        }
        return Ok("archive-copied");
    }
    require(grant())?;
    verify()?;
    if let Some(link) = snapshot {
        require(discard_home_entry(&link))?;
        return Ok("archive-rolled-back");
    }
    // Never propagate the legacy owner's rights into a checkpoint. A separate
    // copy request must acquire its own grant and creates a user-owned stage.
    if owner.requires_private_copy() {
        return Ok("archive-unsupported");
    }
    match link_home_entry(&source, &folder, &leaf) {
        Ok(()) => {
            flush(source.raw()).map_err(Error::system(REFUSED))?;
            require(legacy(source.raw()).map_err(Error::system(REFUSED))?.links == 2)?;
            Ok("archive-linked")
        }
        Err(status) if unsupported(status) => {
            verify()?;
            Ok("archive-unsupported")
        }
        Err(_) => Err(REFUSED.into()),
    }
}

#[cfg(test)]
pub(super) fn exercise(home: &str, sessions: &std::path::Path, proof: &str) -> std::io::Result<()> {
    use std::{fs, os::windows::ffi::OsStrExt};
    let id = "22222222-0000-1111-2222-333333333333";
    let checkpoints = sessions.join(".checkpoints");
    let folder = checkpoints.join(id);
    fs::create_dir(&folder)?;
    let source = sessions.join(format!("{id}.jsonl"));
    let snapshot = folder.join("7.jsonl");
    let intent = checkpoints.join(format!("{id}.transfer"));
    let bytes = vec![b'x'; 2 * 1024 * 1024 + 3];
    fs::write(&source, &bytes)?;
    let open = |path: &std::path::Path| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            READ_ONLY,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap()
    };
    let key =
        |path: &std::path::Path| admission::identity_key(admission::identity(&open(path)).unwrap());
    let prefix = format!(
        "archive-v1\n{proof}\n{id}\n{}\n{}",
        key(&checkpoints),
        key(&folder)
    );
    let fields = format!(
        "{}\n{}\n9\n0\n123\n{}",
        "a".repeat(64),
        "b".repeat(64),
        "c".repeat(64)
    );
    fs::write(
        &intent,
        checkpoint_retirement::marker("7", &fields.split('\n').collect::<Vec<_>>()).unwrap(),
    )?;
    let packet = |kind: &str| {
        let m = if kind == "copy" {
            String::new()
        } else {
            format!("{}\n{fields}", stamp(&open(&intent)).unwrap())
        };
        format!(
            "{prefix}\n{kind}\n7\n{}\n{}\n{m}",
            stamp(&open(&source)).unwrap(),
            bytes.len()
        )
    };
    let until = Instant::now() + Duration::from_secs(30);
    let invalid = || panic!("unverified grant");
    let link = packet("link");
    for bad in [
        link.replace(id, "../other"),
        link.replace("\n7\n", "\n07\n"),
        link.replace(&key(&checkpoints), "stale"),
        link.replace(&fields, &fields.to_uppercase()),
        packet("rollback"),
    ] {
        assert_eq!(archive_session(home, &bad, until, invalid), None);
    }
    assert_eq!(archive_session(home, &link, Instant::now(), invalid), None);
    assert_eq!(archive_session(home, &link, until, || false), None);
    assert!(!snapshot.exists());
    let checked = || {
        assert!(fs::write(&source, b"lost").is_err());
        assert!(crate::faults::move_fixture_entry(&folder, &checkpoints.join("moved")).is_err());
        true
    };
    assert_eq!(
        archive_session(home, &link, until, checked),
        Some("archive-linked")
    );
    assert_eq!(key(&source), key(&snapshot));
    assert_eq!(archive_session(home, &link, until, invalid), None);
    assert_eq!(
        archive_session(home, &packet("rollback"), until, || false),
        None
    );
    assert_eq!(
        archive_session(home, &packet("rollback"), until, checked),
        Some("archive-rolled-back")
    );
    assert!(!snapshot.exists());
    assert_eq!(fs::read(&source)?, bytes);
    assert_eq!(
        archive_session(home, &packet("copy"), until, || false),
        None
    );
    assert_eq!(fs::read_dir(&folder)?.count(), 0);
    assert_eq!(
        archive_session(home, &packet("copy"), until, checked),
        Some("archive-copied")
    );
    assert_ne!(key(&source), key(&snapshot));
    assert_eq!(archive_session(home, &packet("copy"), until, invalid), None);
    assert_eq!(
        archive_session(home, &packet("rollback"), until, invalid),
        None
    );
    assert_eq!(fs::read(&snapshot)?, bytes);
    assert_eq!(fs::read(&source)?, bytes);
    assert_eq!(fs::read_dir(&folder)?.count(), 1);
    assert!(unsupported(0xc00000bb_u32 as i32));
    assert!(!unsupported(0xc0000022_u32 as i32));
    assert!(!unsupported(0xc0000043_u32 as i32));
    Ok(())
}
