//! Retire only an observed checkpoint leaf. The caller can supply neither
//! a path nor arbitrary JSON. Marker bytes must match the publication.
use super::{
    admission,
    configuration::digest,
    descriptor::RawAcl,
    handles::*,
    identity::Identity,
    replace::{
        home_and_user, open_directory, private_acl, regular, stamp, valid_session_id,
        verify_sessions,
    },
};
use crate::{directory::discard_home_entry, windows::*};

const REFUSED: &str = "Checkpoint retirement refused";

fn require(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(REFUSED.into()) }
}

fn integer(value: &str, lower: u64, upper: u64) -> bool {
    value
        .parse::<u64>()
        .is_ok_and(|n| (lower..=upper).contains(&n) && value == n.to_string())
}

// Exact serialization, including the seal and source/copy revisions. This
// rejects duplicate keys (also escaped ones), unknown keys and stale links.
pub(super) fn marker(number: &str, proof: &[&str]) -> Result<String> {
    require(integer(number, 1, 9_007_199_254_740_991))?;
    let [source, copy, end, start, length, seal] = proof else {
        return Err(REFUSED.into());
    };
    for hex in [source, copy, seal] {
        require(
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f')),
        )?;
    }
    require(
        integer(end, 1, 9_007_199_254_740_991)
            && integer(start, 0, 9_007_199_254_740_991)
            && integer(length, 1, 32 * 1024 * 1024 + 1),
    )?;
    Ok(format!(
        r#"{{"compactNum":{number},"archive":{{"source":"{source}","copy":"{copy}","end":{end}}},"start":{start},"length":{length},"seal":"{seal}"}}"#
    ))
}

pub(super) fn verify_directories(
    user: &Identity,
    acl: &RawAcl,
    (checkpoints, checkpoints_id): (&Handle, &str),
    (folder, folder_id): (&Handle, &str),
) -> Result<(RawAcl, RawAcl)> {
    let outer = private_acl(admission::read(checkpoints)?.1, user, Some((acl, true)))?;
    let inner = private_acl(admission::read(folder)?.1, user, Some((&outer, true)))?;
    require(admission::identity_key(admission::identity(checkpoints)?) == checkpoints_id)?;
    require(admission::identity_key(admission::identity(folder)?) == folder_id)?;
    Ok((outer, inner))
}

pub(super) fn retire(home: &str, request: &str, grant: impl FnOnce() -> bool) -> Result<u8> {
    require(request.len() <= 2048 && request.is_ascii())?;
    let fields = request.split('\n').collect::<Vec<_>>();
    let [
        "checkpoint-retire-v1",
        sid,
        root_id,
        sessions_id,
        id,
        checkpoints_id,
        folder_id,
        kind,
        number,
        target_id,
        hash,
        proof @ ..,
    ] = fields.as_slice()
    else {
        return Err(REFUSED.into());
    };
    require(
        valid_session_id(id) && integer(number, 1, 9_007_199_254_740_991) && !target_id.is_empty(),
    )?;
    let (name, expected) = match *kind {
        "snapshot" if proof.is_empty() && hash.is_empty() => (format!("{number}.jsonl"), None),
        "pending" => (
            "history-pending.json".to_owned(),
            Some(marker(number, proof)?),
        ),
        "transfer" => (format!("{id}.transfer"), Some(marker(number, proof)?)),
        _ => return Err(REFUSED.into()),
    };
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let checkpoints = open_directory(&creation, &sessions, ".checkpoints", false)?;
    let folder = open_directory(&creation, &checkpoints, id, false)?;
    let transfer = *kind == "transfer";
    let parent = if transfer { &checkpoints } else { &folder };
    let target = creation
        .relative(
            &HomeOpen {
                access: READ_ONLY | DELETE,
                share: SHARE_READ,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            parent,
            &ascii(&name),
            false,
            REFUSED,
        )?
        .ok_or(REFUSED)?;
    let verify = || -> Result<()> {
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let (outer, inner) = verify_directories(
            &user,
            &acl,
            (&checkpoints, checkpoints_id),
            (&folder, folder_id),
        )?;
        regular(&target)?;
        private_acl(
            read_descriptor(&target)?.1,
            &user,
            Some((if transfer { &outer } else { &inner }, false)),
        )?;
        require(stamp(&target)? == *target_id)?;
        if let Some(expected) = &expected {
            require(
                hash.len() == 44
                    && size(target.raw()).map_err(Error::system(REFUSED))? == expected.len() as i64,
            )?;
            let mut actual = vec![0; expected.len()];
            seek(target.raw(), 0).map_err(Error::system(REFUSED))?;
            read_exact(target.raw(), &mut actual).map_err(Error::system(REFUSED))?;
            require(actual == expected.as_bytes())?;
            seek(target.raw(), 0).map_err(Error::system(REFUSED))?;
            require(digest(&mut super::configuration::borrowed_file(&target))? == *hash)?;
        }
        Ok(())
    };
    verify()?;
    require(grant())?;
    verify()?;
    require(discard_home_entry(&target))?;
    Ok(b'C')
}

#[cfg(test)]
pub(super) fn exercise(
    home: &str,
    checkpoints: &std::path::Path,
    proof: &str,
    id: &str,
) -> std::io::Result<()> {
    use super::replace::replace_configuration;
    use std::{fs, os::windows::ffi::OsStrExt};
    let open = |path: &std::path::Path| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            READ_ONLY,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap()
    };
    let folder = checkpoints.join(id);
    let key =
        |path: &std::path::Path| admission::identity_key(admission::identity(&open(path)).unwrap());
    let prefix = format!(
        "checkpoint-retire-v1\n{proof}\n{}\n{}",
        key(checkpoints),
        key(&folder)
    );
    let invalid = || panic!("invalid proof");
    let snapshot = folder.join("4.jsonl");
    fs::write(&snapshot, b"prior")?;
    let request = || {
        format!(
            "{prefix}\nsnapshot\n4\n{}\n",
            stamp(&open(&snapshot)).unwrap()
        )
    };
    let stale = request();
    crate::faults::move_fixture_entry(&snapshot, &folder.join("saved"))?;
    fs::write(&snapshot, b"other")?;
    for bad in [
        stale,
        request().replace("\n4\n", "\n04\n"),
        request().replace(id, "../other"),
        request().replace(&key(checkpoints), "stale"),
    ] {
        assert_eq!(replace_configuration(home, &bad, invalid), b'X');
    }
    assert_eq!(replace_configuration(home, &request(), || false), b'X');
    assert_eq!(fs::read(&snapshot)?, b"other");
    assert_eq!(
        replace_configuration(home, &request(), || {
            assert!(fs::write(&snapshot, b"lost").is_err());
            assert!(crate::faults::move_fixture_entry(&snapshot, &folder.join("moved")).is_err());
            true
        }),
        b'C'
    );
    assert!(!snapshot.exists());
    let fields = [
        "a".repeat(64),
        "b".repeat(64),
        "9".to_owned(),
        "0".to_owned(),
        "123".to_owned(),
        "c".repeat(64),
    ];
    let raw = marker("4", &fields.iter().map(String::as_str).collect::<Vec<_>>()).unwrap();
    for (kind, path) in [
        ("pending", folder.join("history-pending.json")),
        ("transfer", checkpoints.join(format!("{id}.transfer"))),
    ] {
        let request = || {
            let file = open(&path);
            let hash = digest(&mut super::configuration::borrowed_file(&file)).unwrap();
            format!(
                "{prefix}\n{kind}\n4\n{}\n{hash}\n{}",
                stamp(&file).unwrap(),
                fields.join("\n")
            )
        };
        fs::write(&path, raw.replacen('{', r#"{"compactNum":4,"#, 1))?;
        assert_eq!(replace_configuration(home, &request(), invalid), b'X');
        fs::write(&path, &raw)?;
        let stale = request();
        let hash = stale.split('\n').nth(10).unwrap();
        assert_eq!(
            replace_configuration(home, &stale.replace(hash, &"A".repeat(44)), invalid),
            b'X'
        );
        assert_eq!(
            replace_configuration(home, &stale.replace(&fields[1], &fields[0]), invalid),
            b'X'
        );
        assert_eq!(replace_configuration(home, &stale, || false), b'X');
        assert_eq!(fs::read(&path)?, raw.as_bytes());
        assert_eq!(replace_configuration(home, &stale, || true), b'C');
        assert!(!path.exists());
    }
    fs::write(&snapshot, b"retained")?;
    crate::faults::link_fixture_entry(&snapshot, &folder.join("alias-to-snapshot"))?;
    assert_eq!(replace_configuration(home, &request(), invalid), b'X');
    assert_eq!(fs::read(&snapshot)?, b"retained");
    Ok(())
}
