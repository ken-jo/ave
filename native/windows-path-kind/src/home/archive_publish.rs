//! Publish an intent before linking a transcript, or a recovery marker once
//! its independent snapshot exists. No path or JSON text crosses the grant.
use super::{
    admission,
    checkpoint_retirement::{marker, verify_directories},
    descriptor::RawAcl,
    handles::*,
    replace::{
        SessionDataOwner, home_and_user, open_directory, private_acl, regular, stamp,
        valid_session_id, verify_sessions,
    },
    stage::{Stage, digest},
};
use crate::{directory::rename_home_entry, windows::*};

const REFUSED: &str = "Checkpoint publication refused";

fn require(ok: bool) -> Result<()> {
    ok.then_some(()).ok_or_else(|| REFUSED.into())
}

// Match historyRevision on the exact, no-follow NTFS handle, including the
// change clock. An equivalent length and restored mtime are insufficient.
fn revision(id: &str, file: &Handle) -> Result<String> {
    let old = regular(file)?;
    let clock = basic(file.raw()).map_err(Error::system(REFUSED))?;
    let ns = |ticks: i64| (i128::from(ticks) - 116444736000000000) * 100;
    let bytes = size(file.raw()).map_err(Error::system(REFUSED))?;
    let value = format!(
        "{id}:{}:{}:{bytes}:{}:{}",
        old.volume,
        old.index(),
        ns(clock.write),
        ns(clock.change)
    );
    digest(&mut value.as_bytes())
}

pub(super) fn publish(home: &str, request: &str, grant: impl FnOnce() -> bool) -> Result<u8> {
    require(request.len() <= 2048 && request.is_ascii())?;
    let [
        kind,
        sid,
        root_id,
        sessions_id,
        id,
        checkpoints_id,
        folder_id,
        operation,
        number,
        before,
        hash,
        source,
        copy,
        end,
        start,
        length,
        seal,
        live,
        saved,
    ]: [&str; 19] = request
        .split('\n')
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| REFUSED)?;
    require(kind == "checkpoint-publish-v1" && valid_session_id(id) && !live.is_empty())?;
    let body = marker(number, &[source, copy, end, start, length, seal])?;
    let transfer = operation == "transfer";
    let leaf = match operation {
        "transfer" if before.is_empty() && saved.is_empty() => format!("{id}.transfer"),
        "pending" if !saved.is_empty() => "history-pending.json".to_owned(),
        _ => return Err(REFUSED.into()),
    };
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let checkpoints = open_directory(&creation, &sessions, ".checkpoints", false)?;
    let folder = open_directory(&creation, &checkpoints, id, false)?;
    let parent = if transfer { &checkpoints } else { &folder };
    let open = |directory: &Handle, name: &str, share| {
        creation.relative(
            &HomeOpen {
                access: READ_ONLY,
                share,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            directory,
            &ascii(name),
            false,
            REFUSED,
        )
    };
    let transcript = open(&sessions, &format!("{id}.jsonl"), SHARE_READ)?.ok_or(REFUSED)?;
    let snapshot = format!("{number}.jsonl");
    let original = if transfer {
        None
    } else {
        Some(open(&folder, &snapshot, SHARE_READ)?.ok_or(REFUSED)?)
    };
    let owner = SessionDataOwner::default();
    let verify_file = |file: &Handle, acl: &RawAcl, expected: &str| -> Result<()> {
        regular(file)?;
        private_acl(read_descriptor(file)?.1, &user, Some((acl, false)))?;
        require(stamp(file)? == expected)
    };
    let verify = || -> Result<()> {
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let (outer, inner) = verify_directories(
            &user,
            &acl,
            (&checkpoints, checkpoints_id),
            (&folder, folder_id),
        )?;
        owner.verify(&transcript, &user, &acl)?;
        require(stamp(&transcript)? == live)?;
        if let Some(file) = &original {
            verify_file(file, &inner, saved)?;
            require(revision(id, file)? == copy)?;
        } else {
            require(
                revision(id, &transcript)? == source
                    && open(&folder, &snapshot, SHARE_ALL)?.is_none(),
            )?;
        }
        match open(parent, &leaf, SHARE_ALL)? {
            Some(file) => verify_file(&file, if transfer { &outer } else { &inner }, before),
            None => require(before.is_empty()),
        }
    };
    verify()?;
    let mut stage = Stage::prepare(&creation, parent, body.as_bytes(), hash)?;
    stage.verify(&user.sid)?;
    verify()?;
    require(grant())?;
    stage.verify(&user.sid)?;
    verify()?;
    Ok(
        match rename_home_entry(&stage.handle, parent, &ascii(&leaf), !before.is_empty()) {
            Ok(()) => {
                stage.remove = false;
                b'C'
            }
            Err(code) => match Error::nt(REFUSED)(code).win32 {
                Some(32 | 33) => b'B',
                Some(5) => b'A',
                _ => b'F',
            },
        },
    )
}

#[cfg(test)]
pub(super) fn exercise_private_archive(
    home: &str,
    sessions: &std::path::Path,
    proof: &str,
    id: &str,
) -> String {
    use super::{
        archive::archive_session, configuration, identity::Identity, replace::replace_configuration,
    };
    use std::{
        fs,
        os::windows::ffi::OsStrExt,
        time::{Duration, Instant},
    };
    let open = |path: &std::path::Path| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            READ_ONLY,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap()
    };
    let key = |file: &Handle| admission::identity_key(admission::identity(file).unwrap());
    let user = Identity::current().unwrap();
    let creation = Creation::new(&user.sid).unwrap();
    let root = open_directory(&creation, &open(sessions), ".checkpoints", false).unwrap();
    let dir = open_directory(&creation, &root, id, true).unwrap();
    let prefix = format!("{proof}\n{}\n{}", key(&root), key(&dir));
    let checkpoints = sessions.join(".checkpoints");
    let transfer = checkpoints.join(format!("{id}.transfer"));
    let snapshot = checkpoints.join(id).join("7.jsonl");
    let transcript = sessions.join(format!("{id}.jsonl"));
    let source = revision(id, &open(&transcript)).unwrap();
    let fields = format!("{source}\n{}\n2\n0\n1\n{}", "b".repeat(64), "c".repeat(64));
    let body = marker("7", &fields.split('\n').collect::<Vec<_>>()).unwrap();
    let hash = digest(&mut body.as_bytes()).unwrap();
    let live = stamp(&open(&transcript)).unwrap();
    let publish =
        format!("checkpoint-publish-v1\n{prefix}\ntransfer\n7\n\n{hash}\n{fields}\n{live}\n");
    assert_eq!(replace_configuration(home, &publish, || true), b'C');
    let intent = stamp(&open(&transfer)).unwrap();
    let bytes = fs::read(&transcript).unwrap();
    let link = format!(
        "archive-v1\n{prefix}\nlink\n7\n{live}\n{}\n{intent}\n{fields}",
        bytes.len()
    );
    let until = Instant::now() + Duration::from_secs(30);
    assert_eq!(archive_session(home, &link, until, || false), None);
    if read_descriptor(&open(&transcript))
        .unwrap()
        .1
        .owner
        .as_deref()
        == Some(super::root::ADMINISTRATORS)
    {
        assert_eq!(
            archive_session(home, &link, until, || true),
            Some("archive-unsupported")
        );
    }
    assert!(!snapshot.exists());
    let digest =
        configuration::digest(&mut configuration::borrowed_file(&open(&transfer))).unwrap();
    let retire =
        format!("checkpoint-retire-v1\n{prefix}\ntransfer\n7\n{intent}\n{digest}\n{fields}");
    assert_eq!(replace_configuration(home, &retire, || true), b'C');
    let copy = format!("archive-v1\n{prefix}\ncopy\n7\n{live}\n{}\n", bytes.len());
    assert_eq!(archive_session(home, &copy, until, || false), None);
    assert!(!snapshot.exists());
    assert_eq!(
        archive_session(home, &copy, until, || true),
        Some("archive-copied")
    );
    assert_eq!(fs::read(&snapshot).unwrap(), bytes);
    let file = open(&snapshot);
    assert_ne!(key(&file), key(&open(&transcript)));
    private_acl(read_descriptor(&file).unwrap().1, &user, None).unwrap();
    key(&root)
}

#[cfg(test)]
pub(super) fn exercise(home: &str, sessions: &std::path::Path, proof: &str) -> std::io::Result<()> {
    use super::replace::replace_configuration;
    use std::{fs, os::windows::ffi::OsStrExt};
    let id = "11111111-0000-1111-2222-333333333333";
    let checkpoints = sessions.join(".checkpoints");
    let folder = checkpoints.join(id);
    fs::create_dir(&folder)?;
    let transcript = sessions.join(format!("{id}.jsonl"));
    fs::write(&transcript, "original body\n")?;
    let snapshot = folder.join("7.jsonl");
    let pending = folder.join("history-pending.json");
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
    let key =
        |path: &std::path::Path| admission::identity_key(admission::identity(&open(path)).unwrap());
    let prefix = format!(
        "checkpoint-publish-v1\n{proof}\n{id}\n{}\n{}",
        key(&checkpoints),
        key(&folder)
    );
    let transfer_request = |kind: &str| {
        let prior = if pending.exists() {
            stamp(&open(&pending)).unwrap()
        } else {
            String::new()
        };
        let source = revision(id, &open(&transcript)).unwrap();
        let (copy, saved) = if kind == "pending" {
            (
                revision(id, &open(&snapshot)).unwrap(),
                stamp(&open(&snapshot)).unwrap(),
            )
        } else {
            ("b".repeat(64), String::new())
        };
        let live = stamp(&open(&transcript)).unwrap();
        let seal = "c".repeat(64);
        let fields = [source.as_str(), copy.as_str(), "2", "0", "1", seal.as_str()];
        let expected = marker("7", &fields).unwrap();
        let hash = digest(&mut expected.as_bytes()).unwrap();
        (
            format!(
                "{prefix}\n{kind}\n7\n{prior}\n{hash}\n{}\n{live}\n{saved}",
                fields.join("\n")
            ),
            expected,
        )
    };
    let refused = || panic!("unexpected checkpoint grant");
    let (request, bytes) = transfer_request("transfer");
    for invalid in [
        request.replace(id, "../outside"),
        request.replace("\n7\n", "\n07\n"),
        request.replace("\ntransfer\n", "\nsnapshot\n"),
        request.replace(&key(&folder), "stale"),
        request.replace(&"b".repeat(64), &"c".repeat(64)),
        request.replace(&stamp(&open(&transcript)).unwrap(), "stale"),
    ] {
        assert_eq!(replace_configuration(home, &invalid, refused), b'X');
    }
    assert_eq!(replace_configuration(home, &request, || false), b'X');
    assert!(!transfer.exists());
    assert_eq!(replace_configuration(home, &request, || true), b'C');
    assert_eq!(fs::read(&transfer)?, bytes.as_bytes());
    assert_eq!(replace_configuration(home, &request, refused), b'X');
    fs::write(&snapshot, "original body\n")?;
    let (request, bytes) = transfer_request("pending");
    assert_eq!(
        replace_configuration(home, &request, || {
            assert!(fs::write(&snapshot, "changed").is_err());
            fs::write(&pending, "concurrent").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&pending)?, b"concurrent");
    let (request, _) = transfer_request("pending");
    assert_eq!(replace_configuration(home, &request, || true), b'C');
    assert_eq!(fs::read(&pending)?, bytes.as_bytes());
    assert_eq!(replace_configuration(home, &request, refused), b'X');
    crate::faults::link_fixture_entry(&pending, &folder.join("alias"))?;
    assert_eq!(
        replace_configuration(home, &transfer_request("pending").0, refused),
        b'X'
    );
    assert!(fs::read_dir(&folder)?.all(|file| {
        file.unwrap()
            .path()
            .extension()
            .is_none_or(|ext| ext != "tmp")
    }));
    Ok(())
}
