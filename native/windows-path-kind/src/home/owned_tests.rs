use super::{
    admission,
    boot::recover_configuration_marker,
    configuration::commit_configuration,
    handles::Creation,
    identity::Identity,
    recovery,
    replace::{replace_configuration, replace_session_stream},
};
use crate::windows::*;
use std::{fs, os::windows::ffi::OsStrExt, path::PathBuf};

fn home_hex(path: &str) -> String {
    hex(path.encode_utf16().flat_map(u16::to_le_bytes))
}

fn recover(home: &str) -> String {
    format!(r#"{{"version":1,"operation":"recover-configuration-marker","path":"{home}"}}"#)
}

fn commit(home: &str) -> String {
    format!(
        r#"{{"version":1,"operation":"commit-home-config","home":"{home}","documents":["7b7d","7b7d","7b7d"],"manifest":"7b7d"}}"#
    )
}

#[test]
fn rejects_invalid_home_or_operation_without_a_grant() {
    for path in [
        "",
        ".",
        "C:",
        r"C:\",
        r"C:\one\..\two",
        r"\\host\share",
        r"\\?\C:\home",
        r"C:\home:stream",
    ] {
        let home = home_hex(path);
        assert!(commit_configuration(&home, &commit(&home)).is_none());
        assert!(recover_configuration_marker(&home, &recover(&home)).is_none());
    }
    let home = home_hex(r"C:\test");
    for operation in [
        "create-private-directory",
        "upgrade-legacy-directory",
        "acknowledge-home-repair",
    ] {
        let input = recover(&home).replace("recover-configuration-marker", operation);
        assert!(recover_configuration_marker(&home, &input).is_none());
    }
    for request in [
        String::new(),
        "x\n".repeat(100_000),
        "bad\0data".into(),
        "X\n".repeat(11),
    ] {
        assert_eq!(
            replace_configuration(&home, &request, || panic!("invalid grant")),
            b'X'
        );
        assert!(commit_configuration(&home, &request).is_none());
    }
}

#[test]
fn owner_binding_holds_across_recovery_commit_and_revocation() -> std::io::Result<()> {
    let Some(scratch) = std::env::var_os("AVE_TEST_TMP_ROOT") else {
        return Ok(());
    };
    let scratch = PathBuf::from(scratch);
    assert!(scratch.is_absolute());
    let parent = open_absolute(
        &scratch.as_os_str().encode_wide().collect::<Vec<_>>(),
        0x00100001,
        SHARE_ALL,
        0x02000000 | OPEN_REPARSE,
    )
    .unwrap();
    let user = Identity::current().unwrap();
    let creation = Creation::new(&user.sid).unwrap();
    let name = format!("ave-effects-{}", recovery::unique_suffix().unwrap());
    let path = scratch.join(&name);
    let root = recovery::open(&creation, &parent, &ascii(&name), CREATE, true, true, true)
        .unwrap()
        .unwrap();
    let root_id = admission::identity_key(admission::identity(&root).unwrap());
    let config = recovery::open(&creation, &root, &ascii("config"), CREATE, true, true, true)
        .unwrap()
        .unwrap();
    drop(config);
    drop(root);
    check_pre_repair_lock(&path)?;
    let home = hex(path.as_os_str().encode_wide().flat_map(u16::to_le_bytes));
    let wrong = format!("{home}4100");
    let marker = path.join("config").join(".ave-config-migrated");
    fs::write(&marker, b"interrupted")?;
    let request = recover(&home);
    assert!(recover_configuration_marker(&wrong, &request).is_none());
    assert_eq!(fs::read(&marker)?, b"interrupted");
    assert_eq!(
        recover_configuration_marker(&home, &request).unwrap(),
        "{\"version\":1,\"operation\":\"recover-configuration-marker\",\"rows\":[\"uncommitted\",\"complete\"]}\r\n"
    );
    assert!(!marker.exists());
    assert!(commit_configuration(&wrong, &commit(&home)).is_none());
    assert!(!marker.exists());
    assert_eq!(
        commit_configuration(&home, &commit(&home)).unwrap(),
        "{\"version\":1,\"operation\":\"commit-home-config\",\"rows\":[{\"code\":\"complete\"}]}\r\n"
    );
    assert_eq!(
        recover_configuration_marker(&home, &request).unwrap(),
        "{\"version\":1,\"operation\":\"recover-configuration-marker\",\"rows\":[\"committed\",\"complete\"]}\r\n"
    );

    let cleanup = format!(r#"{{"version":1,"operation":"commit-home-config","home":"{home}"}}"#);
    assert!(commit_configuration(&wrong, &cleanup).is_none());
    assert_eq!(
        commit_configuration(&home, &cleanup).unwrap(),
        "{\"version\":1,\"operation\":\"commit-home-config\",\"rows\":[{\"code\":\"complete\"}]}\r\n"
    );

    let name = ".permissions.json.123.12345678-1234-1234-1234-123456789abc.tmp";
    let staged = path.join(name);
    let target = path.join("permissions.json");
    fs::write(&staged, b"{}")?;
    let handle = open_absolute(
        &staged.as_os_str().encode_wide().collect::<Vec<_>>(),
        super::handles::READ_ONLY,
        SHARE_ALL,
        OPEN_REPARSE,
    )
    .unwrap();
    let facts = legacy(handle.raw()).unwrap();
    let birth = (i128::from(basic(handle.raw()).unwrap().creation) - 116444736000000000) * 100;
    drop(handle);
    let sid = String::from_utf16(&user.principal().unwrap()).unwrap();
    let message = format!(
        "{home}\n{sid}\n{root_id}\n\n\npermissions.json\n\n{name}\n{}:{}:{birth}\n2\nRBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=",
        facts.volume,
        facts.index()
    );
    assert_eq!(
        replace_configuration(&wrong, &message, || panic!("other home")),
        b'X'
    );
    let mut grants = 0;
    assert_eq!(
        replace_configuration(&home, &message, || {
            grants += 1;
            assert_eq!(
                fs::write(&staged, b"lost").unwrap_err().raw_os_error(),
                Some(32)
            );
            false
        }),
        b'X'
    );
    assert_eq!(grants, 1);
    assert!(!target.exists());
    // A different owner creates the previously absent name during the grant.
    // The post-grant verification must leave the new document untouched.
    assert_eq!(
        replace_configuration(&home, &message, || {
            fs::write(&target, b"other").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"other");
    crate::faults::move_fixture_entry(&target, &path.join("previous"))?;
    assert_eq!(replace_configuration(&home, &message, || true), b'C');
    assert_eq!(fs::read(&target)?, b"{}");
    assert!(!staged.exists());
    assert_eq!(
        replace_configuration(&home, &message, || panic!("replay")),
        b'X'
    );
    // Exercise the core-only variant against the same sealed private root.
    crate::faults::move_fixture_entry(&target, &path.join("before-core"))?;
    let body = "{\n  \"label\": \"\u{d55c}\u{ae00}\"\n}\n";
    let hash = "sddXqlMwoLLangXRSeaWPs/bLsBP9YIu9Ux/9BPBjHo=";
    let request = format!(
        "permissions-v1\n{sid}\n{root_id}\n\n{}\n{hash}\n{body}",
        body.len()
    );
    let stages = || -> Vec<_> {
        fs::read_dir(&path)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "tmp"))
            .collect()
    };
    for invalid in [
        request.replace(&root_id, "wrong"),
        request.replace(&sid, "wrong"),
        request.replace(hash, &"0".repeat(44)),
        request.replace(body, "{}"),
        request.replace(body, &"x".repeat(1024 * 1024 + 1)),
    ] {
        assert_eq!(
            replace_configuration(&home, &invalid, || panic!("invalid proof")),
            b'X'
        );
        assert!(!target.exists() && stages().is_empty());
    }
    assert_eq!(
        replace_configuration(&home, &request, || {
            let entries = stages();
            assert_eq!(entries.len(), 1);
            assert_eq!(
                fs::write(&entries[0], b"lost").unwrap_err().raw_os_error(),
                Some(32)
            );
            assert!(!target.exists());
            false
        }),
        b'X'
    );
    assert!(!target.exists() && stages().is_empty());
    assert_eq!(
        replace_configuration(&home, &request, || {
            fs::write(&target, b"new target").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"new target");
    assert!(stages().is_empty());
    crate::faults::move_fixture_entry(&target, &path.join("newer"))?;
    assert_eq!(replace_configuration(&home, &request, || true), b'C');
    assert_eq!(fs::read(&target)?, body.as_bytes());
    assert!(stages().is_empty());
    assert_eq!(
        replace_configuration(&home, &request, || panic!("replayed creation")),
        b'X'
    );
    let current = open_absolute(
        &target.as_os_str().encode_wide().collect::<Vec<_>>(),
        super::handles::READ_ONLY,
        SHARE_ALL,
        OPEN_REPARSE,
    )
    .unwrap();
    let stamp = format!(
        "{}:0x{:016x}",
        admission::identity_key(admission::identity(&current).unwrap()),
        basic(current.raw()).unwrap().change
    );
    drop(current);
    let update = format!(
        "permissions-v1\n{sid}\n{root_id}\n{stamp}\n2\nRBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=\n{{}}"
    );
    assert_eq!(replace_configuration(&home, &update, || true), b'C');
    assert_eq!(fs::read(&target)?, b"{}");
    assert_eq!(
        replace_configuration(&home, &update, || panic!("stale target")),
        b'X'
    );
    assert!(stages().is_empty());
    session_catalog_checks(&path)?;
    session_replacement(&path, &home, &sid, &root_id)?;
    crate::faults::remove_fixture_tree(&path)
}

fn check_pre_repair_lock(parent: &std::path::Path) -> std::io::Result<()> {
    use super::profile::ProfilePin;

    let path = parent.join("inherited");
    let runtime = path.join("host-runtime");
    fs::create_dir(&path)?;
    let mutex = runtime.join("instance.sqlite");
    let units = path.as_os_str().encode_wide().collect::<Vec<_>>();
    let root = home_hex(path.to_str().unwrap());
    let pin = ProfilePin::acquire(&root, &units).expect("admit inherited lock before boot repair");
    assert!(pin.valid());
    assert!(fs::read(&mutex)?.is_empty());
    assert!(ProfilePin::acquire(&root, &units).is_none());
    // An append relies on this pin between host admission and the fresh
    // per-write pin, and again until the host verifies the durable receipt.
    let moved = parent.with_extension("moved");
    assert!(!moved.exists());
    assert!(crate::faults::move_fixture_entry(parent, &moved).is_err());
    assert!(crate::faults::move_fixture_entry(&path, &parent.join("replaced")).is_err());
    assert!(pin.valid());
    drop(pin);
    // Positive control: the exact same move works after the epoch ends.
    crate::faults::move_fixture_entry(parent, &moved)?;
    crate::faults::move_fixture_entry(&moved, parent)?;
    assert!(ProfilePin::acquire(&root, &units).is_some());
    fs::write(&mutex, b"unexpected")?;
    assert!(ProfilePin::acquire(&root, &units).is_none());
    fs::write(&mutex, b"")?;
    crate::faults::link_fixture_entry(&mutex, &runtime.join("alias"))?;
    assert!(ProfilePin::acquire(&root, &units).is_none());
    crate::faults::remove_fixture_tree(&path)
}

fn session_catalog_checks(path: &std::path::Path) -> std::io::Result<()> {
    use super::session_catalog::session_catalog;
    use std::{
        io::Write,
        time::{Duration, UNIX_EPOCH},
    };

    let home = path.as_os_str().encode_wide().collect::<Vec<_>>();
    let dir = path.join("sessions");
    assert!(session_catalog(&home).is_none());
    fs::create_dir(&dir)?;
    fs::write(dir.join("state.json"), b"{}")?;
    assert_eq!(session_catalog(&home), Some(Vec::new()));

    // Force at least two 64 KiB batches. Compare against individual stats,
    // including timestamps immediately on either side of Node's rounding tie.
    let row = |id: &str, meta: fs::Metadata| -> std::io::Result<_> {
        let age = meta.modified()?.duration_since(UNIX_EPOCH).unwrap();
        let ms = age.as_secs() as f64 * 1000.0 + age.subsec_nanos() as f64 / 1e6;
        Ok((id.to_owned(), meta.len(), ms.round() as i64))
    };
    let stat = |id: &str| row(id, fs::metadata(dir.join(format!("{id}.jsonl")))?);
    let mut expected = Vec::new();
    for i in 0..1050 {
        let id = format!("12345678-4321-1234-1234-{i:012x}");
        let file = dir.join(format!("{id}.jsonl"));
        fs::write(&file, i.to_string())?;
        if let Some(nanos) = [499800, 499900, 500000, 999900].get(i) {
            let time = UNIX_EPOCH + Duration::new(1_767_872_078, *nanos);
            fs::OpenOptions::new()
                .write(true)
                .open(&file)?
                .set_modified(time)?;
        }
        expected.push(stat(&id)?);
    }
    let mut actual = session_catalog(&home).unwrap();
    actual.sort_unstable();
    assert_eq!(actual, expected);

    let id = &expected[0].0;
    let mut writer = fs::OpenOptions::new()
        .write(true)
        .open(dir.join(format!("{id}.jsonl")))?;
    writer.write_all(b"longer")?;
    let hint = || {
        session_catalog(&home)
            .unwrap()
            .into_iter()
            .find(|row| row.0 == *id)
            .unwrap()
    };
    // NTFS can report a stale directory entry before explicit time
    // changes or close. The catalog must match stat in all three states.
    for explicit_time in [false, true] {
        if explicit_time {
            writer.set_modified(UNIX_EPOCH + Duration::from_secs(1_767_872_100))?;
        }
        let open = hint();
        assert_eq!(open.1, 6);
        assert_eq!(open, stat(id)?);
        assert_eq!(open, row(id, writer.metadata()?)?);
    }
    drop(writer);
    assert_eq!(hint(), stat(id)?);
    fs::write(dir.join("invalid.jsonl"), b"")?;
    assert!(session_catalog(&home).is_none());
    crate::faults::remove_fixture_tree(&dir)
}

fn session_replacement(
    path: &std::path::Path,
    home: &str,
    sid: &str,
    root_id: &str,
) -> std::io::Result<()> {
    // Create both directory and initial target by inheritance, as Node does.
    let directory = path.join("sessions");
    fs::create_dir(&directory)?;
    let sessions = open_absolute(
        &directory.as_os_str().encode_wide().collect::<Vec<_>>(),
        super::handles::READ_ONLY,
        SHARE_ALL,
        0x02000000 | OPEN_REPARSE,
    )
    .unwrap();
    let directory_id = admission::identity_key(admission::identity(&sessions).unwrap());
    drop(sessions);
    let checkpoints = directory.join(".checkpoints");
    fs::create_dir(&checkpoints)?;
    let lifecycle = "4ecf664f-824b-437f-8741-4a5ad5e04372";
    fs::write(directory.join(format!("{lifecycle}.jsonl")), b"\n")?;
    fs::write(directory.join(format!("{lifecycle}.meta.json")), b"{}")?;
    fs::create_dir(directory.join(lifecycle))?;
    fs::write(
        directory.join(lifecycle).join("turn-inflight.json"),
        br#"{"v":1,"startedAt":7}"#,
    )?;
    transcript_lifecycle(&directory, lifecycle);
    let id = "a2a-wire-8ab-12345678-1234-1234-1234-123456789abc";
    let target = directory.join(format!("{id}.jsonl"));
    let stamp = || {
        let handle = open_absolute(
            &target.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            OPEN_REPARSE,
        )
        .unwrap();
        format!(
            "{}:0x{:016x}",
            admission::identity_key(admission::identity(&handle).unwrap()),
            basic(handle.raw()).unwrap().change
        )
    };
    let stages = || -> Vec<_> {
        fs::read_dir(&directory)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "tmp"))
            .collect()
    };
    active_recovery(&directory, home, sid, root_id, &directory_id)?;
    record_recovery(&directory, home, sid, root_id, &directory_id)?;
    assert!(stages().is_empty());
    let marker = directory.join(".search-repair.json");
    let request = |prior: &str, digest: &str, body: &str| {
        format!("search-repair-v1\n{sid}\n{root_id}\n{directory_id}\n{prior}\n5\n{digest}\n{body}")
    };
    let true_digest = "oX/PCi9Q4tSV5PkM4mNBDtwYOt1sYmmaL6y8z2BBD3Q=";
    let create_marker = request("", true_digest, "true\n");
    for invalid in [
        request("", "OOC53oF/ZFxL7DfA1KPli67MywQPVxjcBppyxzhaC+0=", "null\n"),
        request("prior", true_digest, "true\n"),
        create_marker.replace(&directory_id, root_id),
    ] {
        assert_eq!(
            replace_configuration(home, &invalid, || panic!("bad marker")),
            b'X'
        );
    }
    assert_eq!(replace_configuration(home, &create_marker, || false), b'X');
    assert!(!marker.exists() && stages().is_empty());
    assert_eq!(replace_configuration(home, &create_marker, || true), b'C');
    assert_eq!(fs::read(&marker)?, b"true\n");
    fs::write(&marker, br#"{"owed":["a"]}"#)?;
    assert_eq!(replace_configuration(home, &create_marker, || true), b'X');
    assert_eq!(fs::read(&marker)?, br#"{"owed":["a"]}"#);
    let marker_stamp = {
        let file = open_absolute(
            &marker.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            OPEN_REPARSE,
        )
        .unwrap();
        super::replace::stamp(&file).unwrap()
    };
    let promote = request(&marker_stamp, true_digest, "true\n");
    assert_eq!(replace_configuration(home, &promote, || false), b'X');
    assert_eq!(fs::read(&marker)?, br#"{"owed":["a"]}"#);
    assert_eq!(replace_configuration(home, &promote, || true), b'C');
    assert_eq!(fs::read(&marker)?, b"true\n");
    assert_eq!(replace_configuration(home, &promote, || true), b'X');
    crate::faults::move_fixture_entry(&marker, &path.join("saved-intent"))?;

    let touch = |before: &str, mode: &str| {
        format!("touch-v1\n{sid}\n{root_id}\n{directory_id}\n{id}\n{before}\n{mode}")
    };
    let create_empty = touch("", "ensure");
    for denied in [
        touch("", "truncate"),
        touch("unexpected", "bump"),
        create_empty.replace(id, "../escape"),
        create_empty.replace(root_id, &directory_id),
        create_empty.replace(sid, "wrong"),
    ] {
        assert_eq!(
            replace_configuration(home, &denied, || panic!("invalid touch")),
            b'X'
        );
    }
    assert_eq!(replace_configuration(home, &create_empty, || false), b'X');
    assert!(!target.exists());
    assert_eq!(replace_configuration(home, &create_empty, || true), b'C');
    assert!(fs::read(&target)?.is_empty());
    fs::write(&target, b"original")?;
    fs::OpenOptions::new()
        .write(true)
        .open(&target)?
        .set_modified(std::time::UNIX_EPOCH)?;
    let before_touch = stamp();
    let bump = touch(&before_touch, "bump");
    assert_eq!(
        replace_configuration(home, &create_empty, || panic!("replay")),
        b'X'
    );
    assert_eq!(
        replace_configuration(home, &touch(&before_touch, "ensure"), || true),
        b'C'
    );
    assert_eq!(
        replace_configuration(home, &bump, || {
            assert!(
                crate::faults::move_fixture_entry(&target, &directory.join("swapped")).is_err()
            );
            false
        }),
        b'X'
    );
    assert_eq!(fs::metadata(&target)?.modified()?, std::time::UNIX_EPOCH);
    assert_eq!(replace_configuration(home, &bump, || true), b'C');
    assert!(fs::metadata(&target)?.modified()? > std::time::UNIX_EPOCH);
    assert_eq!(fs::read(&target)?, b"original");
    // Positive control after grant revocation releases the handle.
    crate::faults::move_fixture_entry(&target, &directory.join("swapped"))?;

    let prefix = format!("session-v1\n{sid}\n{root_id}\n{directory_id}\n{id}\n");
    let body = "{\"text\":\"\u{d55c}\u{ae00}\"}\n{}\n";
    let hash = "ucgOFWG1duafT/BW1Ig2dD9/5dO4mRPflVCr2Ntq5/A=";
    let request = |stamp: &str| format!("{prefix}{stamp}\n{}\n{hash}\n{body}", body.len());
    let create = request("");
    for invalid in [
        create.replace(root_id, &directory_id),
        create.replace(&directory_id, root_id),
        create.replace(sid, "wrong"),
        create.replace(id, "other"),
        create.replace(id, &format!(r"..\{id}")),
        create.replace(hash, &"0".repeat(44)),
        create.replace(body, body.trim_end()),
        create.replace(body, &body.replace("{}", "é")),
    ] {
        assert_eq!(
            replace_configuration(home, &invalid, || panic!("invalid session")),
            b'X'
        );
        assert!(!target.exists() && stages().is_empty());
    }
    let mut entered_grant = false;
    assert_eq!(
        replace_configuration(home, &create, || {
            entered_grant = true;
            assert!(crate::faults::move_fixture_entry(&directory, &path.join("moved")).is_err());
            let pending = stages();
            assert_eq!(pending.len(), 1);
            assert_eq!(
                fs::write(&pending[0], b"lost").unwrap_err().raw_os_error(),
                Some(32)
            );
            false
        }),
        b'X'
    );
    assert!(entered_grant && !target.exists() && stages().is_empty());
    assert_eq!(
        replace_configuration(home, &create, || {
            fs::write(&target, b"other").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"other");
    assert!(stages().is_empty());
    let update = request(&stamp());
    assert_eq!(replace_configuration(home, &update, || true), b'C');
    assert_eq!(fs::read(&target)?, body.as_bytes());
    assert_eq!(
        replace_configuration(home, &update, || panic!("stale target")),
        b'X'
    );
    let empty = |stamp: &str| {
        format!("{prefix}{stamp}\n1\nAbpHGcgLb+kRsJGnwFEktk7uzpZOCcBY74+YBdrKVGs=\n\n")
    };
    let update = empty(&stamp());
    assert_eq!(
        replace_configuration(home, &update, || {
            crate::faults::move_fixture_entry(&target, &directory.join("prior")).unwrap();
            fs::write(&target, b"concurrent").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"concurrent");
    crate::faults::move_fixture_entry(&target, &directory.join("changed"))?;
    assert_eq!(replace_configuration(home, &empty(""), || true), b'C');
    assert_eq!(fs::read(&target)?, b"\n");
    let alias = directory.join("alias");
    crate::faults::link_fixture_entry(&target, &alias)?;
    assert_eq!(
        replace_configuration(home, &request(&stamp()), || panic!("linked transcript")),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"\n");
    assert_eq!(fs::read(&alias)?, b"\n");
    let archive = |number: &str| request(&format!("{}@{number}", stamp()));
    let folder = checkpoints.join(id);
    fs::create_dir(&folder)?;
    fs::write(folder.join("1.jsonl"), b"\n")?;
    assert_eq!(
        replace_configuration(home, &archive("1"), || panic!("unrelated archive")),
        b'X'
    );
    let snapshot = folder.join("2.jsonl");
    crate::faults::move_fixture_entry(&alias, &snapshot)?;
    for number in ["0", "02", "../2", "3"] {
        assert_eq!(
            replace_configuration(home, &archive(number), || panic!("bad checkpoint")),
            b'X'
        );
    }
    let mut asked = false;
    assert_eq!(
        replace_configuration(home, &archive("2"), || {
            asked = true;
            false
        }),
        b'X'
    );
    assert!(asked);
    assert_eq!(fs::read(&snapshot)?, b"\n");
    assert_eq!(replace_configuration(home, &archive("2"), || true), b'C');
    assert_eq!(fs::read(&target)?, body.as_bytes());
    assert_eq!(fs::read(&snapshot)?, b"\n");
    let append = |before: &str, size: usize| {
        format!(
            "append-v1\n{sid}\n{root_id}\n{directory_id}\n{id}\n{before}\n{size}\n{}\n{hash}\n{body}",
            body.len()
        )
    };
    let input = append(&stamp(), body.len());
    for invalid in [
        append(&stamp(), 0),
        append("other", body.len()),
        input.replace(hash, &"0".repeat(44)),
        input.replace(id, "../other"),
    ] {
        assert!(
            super::append::append_session(home, &invalid, || panic!("invalid append")).is_none()
        );
    }
    let mut entered = false;
    assert!(
        super::append::append_session(home, &input, || {
            entered = true;
            false
        })
        .is_none()
    );
    assert!(entered);
    assert_eq!(fs::read(&target)?, body.as_bytes());
    let result = super::append::append_session(home, &input, || true).expect("append");
    assert_eq!(fs::read(&target)?, body.repeat(2).as_bytes());
    assert_eq!(result, format!("{}\n{}\n0", stamp(), body.len() * 2));
    assert!(super::append::append_session(home, &input, || panic!("append replay")).is_none());
    fs::write(&target, "fragment")?;
    let result =
        super::append::append_session(home, &append(&stamp(), 8), || true).expect("repair");
    assert_eq!(fs::read(&target)?, format!("fragment\n{body}").as_bytes());
    assert_eq!(result, format!("{}\n{}\n1", stamp(), body.len() + 9));
    fs::write(&target, body)?;
    let stream = prefix.replacen("session-v1", "session-stream-v1", 1);
    let hash = "SyLHWEDlUrYTgejUeOJnN8LxDP/G5FGYAyKHTTdoE0Y=";
    let header = format!("{stream}{}\n1048594\n{hash}", stamp());
    let no_grant = || panic!("invalid stream");
    assert_eq!(replace_configuration(home, &header, no_grant), b'X');
    for invalid in [
        create,
        format!("{header}\n"),
        header.replace("1048594", "1048576"),
        header.replace("1048594", "01048594"),
        header.replace("1048594", "9007199254740992"),
        header.replace(&directory_id, root_id),
    ] {
        let unavailable = std::iter::from_fn(|| panic!("consumed before preflight"));
        assert_eq!(
            replace_session_stream(home, &invalid, unavailable, no_grant),
            b'X'
        );
        assert!(stages().is_empty());
    }
    // The producer may divide a UTF-8 scalar across two chunks. The digest
    // binds the exact order, with no per-chunk decoding or concatenation.
    let produce = |part| match part {
        0 => b"{\"text\":\"".to_vec(),
        1 => vec![b'x'; 1 << 20],
        2 => vec![0xed],
        3 => b"\x95\x9c\xea\xb8\x80\"}\n".to_vec(),
        4 => vec![b'x'; (1 << 20) + 1],
        5 => vec![],
        _ => unreachable!(),
    };
    for sequence in [
        &[0, 1][..],      // truncated
        &[1, 0, 2, 3],    // length and LF intact, digest wrong
        &[0, 1, 2, 3, 5], // an abort after the final bytes
        &[0, 1, 2, 3, 0], // extra data
        &[0, 4],          // oversize chunk
        &[0, 5],          // interrupted body
    ] {
        assert_eq!(
            replace_session_stream(
                home,
                &header,
                sequence.iter().copied().map(produce),
                no_grant
            ),
            b'X'
        );
        assert_eq!(fs::read(&target)?, body.as_bytes());
        assert!(stages().is_empty());
    }
    let valid = || (0..4).map(produce);
    let mut revoked = false;
    assert_eq!(
        replace_session_stream(home, &header, valid(), || {
            revoked = true;
            assert_eq!(stages().len(), 1);
            false
        }),
        b'X'
    );
    assert!(revoked && stages().is_empty());
    assert_eq!(fs::read(&target)?, body.as_bytes());
    assert_eq!(
        replace_session_stream(home, &header, valid(), || true),
        b'C'
    );
    assert_eq!(fs::read(&target)?, valid().flatten().collect::<Vec<_>>());
    assert_eq!(fs::read(&snapshot)?, b"\n");
    let replay = std::iter::from_fn(|| panic!("stale target"));
    assert_eq!(
        replace_session_stream(home, &header, replay, no_grant),
        b'X'
    );
    assert!(stages().is_empty());
    snapshot_transaction(
        home,
        &checkpoints,
        &format!("{sid}\n{root_id}\n{directory_id}"),
    )?;
    super::archive_publish::exercise(
        home,
        &directory,
        &format!("{sid}\n{root_id}\n{directory_id}"),
    )?;
    super::archive::exercise(
        home,
        &directory,
        &format!("{sid}\n{root_id}\n{directory_id}"),
    )?;
    super::checkpoint_retirement::exercise(
        home,
        &checkpoints,
        &format!("{sid}\n{root_id}\n{directory_id}\n{id}"),
        id,
    )?;
    journal_transaction(
        home,
        &directory,
        &format!("{sid}\n{root_id}\n{directory_id}\n{id}"),
        id,
        &stamp(),
    )?;
    tool_result_transaction(
        home,
        &directory,
        &format!("{sid}\n{root_id}\n{directory_id}\n{id}"),
        id,
    )?;
    super::session_delete::exercise(
        home,
        &directory,
        &format!("{sid}\n{root_id}\n{directory_id}"),
    )?;
    metadata_transaction(
        home,
        &directory,
        &format!("{sid}\n{root_id}\n{directory_id}"),
    )?;
    assert!(stages().is_empty());
    Ok(())
}

fn snapshot_transaction(
    home: &str,
    checkpoints: &std::path::Path,
    proof: &str,
) -> std::io::Result<()> {
    use super::{configuration::digest_base64, replace::stamp};
    let digest =
        |mut bytes: &[u8]| digest_base64(crate::directory::hash_config_source(&mut bytes).unwrap());
    let id = "12345678-1234-1111-2222-333333333333";
    let folder = checkpoints.join(id);
    fs::create_dir(&folder)?;
    let target = folder.join("4.jsonl");
    let open = |path: &std::path::Path| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap()
    };
    let key =
        |path: &std::path::Path| admission::identity_key(admission::identity(&open(path)).unwrap());
    let prior = || stamp(&open(&target)).unwrap();
    let bound = format!("{proof}\n{id}\n{}\n{}\n4", key(checkpoints), key(&folder));
    let body = "{\"text\":\"snapshot\"}\n";
    let hash = digest(body.as_bytes());
    let request = |before: &str| {
        format!(
            "snapshot-v1\n{bound}\n{before}\n{}\n{hash}\n{body}",
            body.len()
        )
    };
    let create = request("");
    let denied = || panic!("unexpected snapshot grant");
    let unterminated = format!("{} ", body.trim_end());
    for bad in [
        create.replace(id, "../untrusted"),
        create.replace(&key(checkpoints), "stale"),
        create.replace(&key(&folder), "stale"),
        create.replace("\n4\n", "\n04\n"),
        create.replace("\n4\n", "\n0\n"),
        create.replace("\n4\n", "\n9007199254740992\n"),
        create.replace("\n4\n", "\n../4\n"),
        create.replace("snapshot-v1", "session-v1"),
        create.replace("snapshot-v1", "snapshot-stream-v1"),
        create
            .replace(body, &unterminated)
            .replace(&hash, &digest(unterminated.as_bytes())),
        create.replace(&hash, &"0".repeat(44)),
    ] {
        assert_eq!(replace_configuration(home, &bad, denied), b'X');
    }
    assert_eq!(
        replace_configuration(home, &create, || {
            assert!(
                crate::faults::move_fixture_entry(&folder, &checkpoints.join("moved")).is_err()
            );
            false
        }),
        b'X'
    );
    assert!(!target.exists());
    assert_eq!(
        replace_configuration(home, &create, || {
            fs::write(&target, b"foreign").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"foreign");
    assert_eq!(
        replace_configuration(home, &request(&prior()), || true),
        b'C'
    );
    assert_eq!(fs::read(&target)?, body.as_bytes());
    assert_eq!(replace_configuration(home, &create, denied), b'X');
    assert_eq!(
        replace_configuration(home, &request(&format!("{}@4", prior())), denied),
        b'X'
    );
    let max = create.replace("\n4\n", "\n9007199254740991\n");
    assert_eq!(replace_configuration(home, &max, || true), b'C');
    assert_eq!(
        fs::read(folder.join("9007199254740991.jsonl"))?,
        body.as_bytes()
    );
    let saved = folder.join("prior");
    assert_eq!(
        replace_configuration(home, &request(&prior()), || {
            crate::faults::move_fixture_entry(&target, &saved).unwrap();
            fs::write(&target, b"replacement").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"replacement");
    assert_eq!(fs::read(&saved)?, body.as_bytes());

    let bytes = format!("{}\n", "x".repeat(1 << 20));
    let hash = digest(bytes.as_bytes());
    let header = format!(
        "snapshot-stream-v1\n{bound}\n{}\n{}\n{hash}",
        prior(),
        bytes.len()
    );
    let chunks = || bytes.as_bytes().chunks(1 << 20).map(<[u8]>::to_vec);
    assert_eq!(replace_configuration(home, &header, denied), b'X');
    assert_eq!(
        replace_session_stream(
            home,
            &header.replace(&hash, &"0".repeat(44)),
            chunks(),
            denied
        ),
        b'X'
    );
    for bad in [
        format!("{header}\n"),
        header.replace(&key(&folder), "stale"),
    ] {
        let unread = std::iter::from_fn(|| panic!("invalid snapshot consumed data"));
        assert_eq!(replace_session_stream(home, &bad, unread, denied), b'X');
    }
    assert_eq!(
        replace_session_stream(home, &header, chunks().take(1), denied),
        b'X'
    );
    assert_eq!(
        replace_session_stream(home, &header, chunks(), || false),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"replacement");
    assert_eq!(
        replace_session_stream(home, &header, chunks(), || true),
        b'C'
    );
    assert_eq!(fs::read(&target)?, bytes.as_bytes());
    assert_eq!(
        replace_session_stream(home, &header, chunks(), denied),
        b'X'
    );
    fs::OpenOptions::new()
        .write(true)
        .open(&target)?
        .set_len(128 * 1024 * 1024)?;
    assert_eq!(
        replace_configuration(home, &request(&prior()), denied),
        b'X'
    );
    fs::write(&target, b"protected")?;
    crate::faults::link_fixture_entry(&target, &folder.join("alias"))?;
    assert_eq!(
        replace_configuration(home, &request(&prior()), denied),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"protected");
    assert!(fs::read_dir(&folder)?.all(|file| {
        file.unwrap()
            .path()
            .extension()
            .is_none_or(|ext| ext != "tmp")
    }));
    Ok(())
}

fn active_recovery(
    directory: &std::path::Path,
    home: &str,
    sid: &str,
    root: &str,
    folder: &str,
) -> std::io::Result<()> {
    let source = directory.join(".active-session.json");
    let first = directory.join(".active-session.json.damaged.bak");
    let third = directory.join(".active-session.json.damaged.bak.3");
    let damaged = b"\xff\0{cut";
    fs::write(&source, damaged)?;
    fs::write(&third, b"keep")?;
    let stamp = |path: &std::path::Path| {
        let file = open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            OPEN_REPARSE,
        )
        .unwrap();
        super::replace::stamp(&file).unwrap()
    };
    let prior = stamp(&source);
    let digest = super::configuration::digest(&mut fs::File::open(&source)?).unwrap();
    let request = |slot: &str, target: &str| {
        format!("active-copy-v1\n{sid}\n{root}\n{folder}\n{slot}\n{prior}\n{target}\n6\n{digest}")
    };
    let create = request("1", "");
    for invalid in [
        request("4", ""),
        request("3", ""),
        request("..", ""),
        create.replace(&prior, "changed"),
        create.replace(&digest, &"a".repeat(44)),
        create.replace("\n6\n", "\n7\n"),
    ] {
        assert_eq!(
            replace_configuration(home, &invalid, || panic!("invalid recovery")),
            b'X'
        );
    }
    assert_eq!(replace_configuration(home, &create, || false), b'X');
    assert!(!first.exists());
    assert_eq!(
        replace_configuration(home, &create, || {
            assert!(fs::write(&source, b"changed").is_err());
            true
        }),
        b'C'
    );
    assert_eq!(fs::read(&first)?, damaged);
    assert_eq!(replace_configuration(home, &create, || true), b'X');
    let rotate = request("3", &stamp(&third));
    assert_eq!(replace_configuration(home, &rotate, || false), b'X');
    assert_eq!(fs::read(&third)?, b"keep");
    assert_eq!(replace_configuration(home, &rotate, || true), b'C');
    assert_eq!(fs::read(&third)?, damaged);
    assert_eq!(fs::read(&source)?, damaged);
    let alias = directory.join("alias");
    crate::faults::link_fixture_entry(&source, &alias)?;
    let aliased = request("2", "").replace(&prior, &stamp(&source));
    assert_eq!(
        replace_configuration(home, &aliased, || panic!("linked source")),
        b'X'
    );
    crate::faults::unlink_fixture_entry(&alias)?;
    fs::write(&source, b"second")?;
    assert_eq!(
        replace_configuration(home, &request("2", ""), || true),
        b'X'
    );
    assert!(
        !directory
            .join(".active-session.json.damaged.bak.2")
            .exists()
    );
    assert_eq!(fs::read(&source)?, b"second");
    Ok(())
}

fn record_recovery(
    sessions: &std::path::Path,
    home: &str,
    sid: &str,
    root: &str,
    parent: &str,
) -> std::io::Result<()> {
    let id = "79982883-f93b-4673-86ab-8058ef36262a";
    let directory = sessions.join(id);
    fs::create_dir(&directory)?;
    let open = |path: &std::path::Path| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            OPEN_REPARSE | 0x02000000,
        )
        .unwrap()
    };
    let folder = admission::identity_key(admission::identity(&open(&directory)).unwrap());
    for (kind, suffix, backup) in [
        ("session", ".jsonl", "original.damaged-jsonl"),
        ("metadata", ".meta.json", "record.damaged.bak"),
    ] {
        let source = sessions.join(format!("{id}{suffix}"));
        let damaged = vec![0xff; 128 * 1024 + 1];
        fs::write(&source, &damaged)?;
        let stamp = super::replace::stamp(&open(&source)).unwrap();
        let hash = super::configuration::digest(&mut fs::File::open(&source)?).unwrap();
        let message = format!(
            "{kind}-copy-v1\n{sid}\n{root}\n{parent}\n{id}\n{folder}\n2\n{stamp}\n\n{}\n{hash}",
            damaged.len()
        );
        for invalid in [
            message.replace(id, ".."),
            message.replace(&folder, parent),
            message.replace(&folder, ""),
            message.replace(parent, &folder),
            message.replace(&stamp, "stale"),
            message.replace(&hash, &"b".repeat(44)),
        ] {
            assert_eq!(
                replace_configuration(home, &invalid, || panic!("invalid copy")),
                b'X'
            );
        }
        let target = directory.join(format!("{backup}.2"));
        assert_eq!(replace_configuration(home, &message, || false), b'X');
        assert!(!target.exists());
        assert_eq!(replace_configuration(home, &message, || true), b'C');
        assert_eq!(fs::read(&target)?, damaged);
        assert_eq!(fs::read(&source)?, damaged);
        assert_eq!(replace_configuration(home, &message, || true), b'X');
    }
    Ok(())
}

fn metadata_transaction(
    home: &str,
    directory: &std::path::Path,
    proof: &str,
) -> std::io::Result<()> {
    let id = "sub-abc-12345678-1234-1234-1234-123456789abc";
    let target = directory.join(format!("{id}.meta.json"));
    let stamp = || {
        let handle = open_absolute(
            &target.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            OPEN_REPARSE,
        )
        .unwrap();
        super::replace::stamp(&handle).unwrap()
    };
    let denied = || panic!("invalid metadata reached grant");
    let digest = "RBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=";
    let put = |before: &str| format!("metadata-v1\n{proof}\n{id}\n{before}\n2\n{digest}\n{{}}");
    let create = put("");
    for invalid in [
        create.replace(id, &format!(r"..\{id}")),
        create.replace(id, &format!("{id}.meta.json")),
        create.replace(digest, &"0".repeat(44)),
        create.replace("\n2\n", "\n3\n"),
        put("missing"),
    ] {
        assert_eq!(replace_configuration(home, &invalid, denied), b'X');
    }
    assert_eq!(replace_configuration(home, &create, || false), b'X');
    assert!(!target.exists());
    assert_eq!(replace_configuration(home, &create, || true), b'C');
    assert_eq!(replace_configuration(home, &create, denied), b'X');
    assert_eq!(fs::read(&target)?, b"{}");
    let update = put(&stamp());
    assert_eq!(
        replace_configuration(home, &update, || {
            fs::write(&target, b"newer").unwrap();
            true
        }),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"newer");
    assert_eq!(replace_configuration(home, &update, denied), b'X');
    assert_eq!(replace_configuration(home, &put(&stamp()), || true), b'C');

    let hash = "tPQgOUxpv5mF7oPvR0J3sVFxQGxQsYRoByMholnXMzI=";
    let header = format!(
        "metadata-stream-v1\n{proof}\n{id}\n{}\n1048594\n{hash}",
        stamp()
    );
    let chunks = || {
        [
            br#"{"title":""#.to_vec(),
            vec![b'x'; 1 << 20],
            vec![0xed, 0x95],
            b"\x9c\xea\xb8\x80\"}".to_vec(),
        ]
        .into_iter()
    };
    assert_eq!(replace_configuration(home, &header, denied), b'X');
    for size in ["1048576", "33554433"] {
        let invalid = header.replace("1048594", size);
        let unread = std::iter::from_fn(|| panic!("invalid stream size"));
        assert_eq!(replace_session_stream(home, &invalid, unread, denied), b'X');
    }
    let corrupt = header.replace(hash, &"0".repeat(44));
    assert_eq!(
        replace_session_stream(home, &corrupt, chunks(), denied),
        b'X'
    );
    let aborted = chunks().chain(std::iter::once(Vec::new()));
    assert_eq!(replace_session_stream(home, &header, aborted, denied), b'X');
    assert_eq!(
        replace_session_stream(home, &header, chunks(), || false),
        b'X'
    );
    assert_eq!(fs::read(&target)?, b"{}");
    assert_eq!(
        replace_session_stream(home, &header, chunks(), || true),
        b'C'
    );
    assert_eq!(fs::read(&target)?, chunks().flatten().collect::<Vec<_>>());
    assert!(!directory.join(format!("{id}.jsonl")).exists());

    let folder = directory.join(".checkpoints").join(id);
    fs::create_dir(&folder)?;
    crate::faults::link_fixture_entry(&target, &folder.join("1.jsonl"))?;
    for before in [stamp(), format!("{}@1", stamp())] {
        assert_eq!(replace_configuration(home, &put(&before), denied), b'X');
    }
    assert_eq!(fs::metadata(&target)?.len(), 1_048_594);
    Ok(())
}

fn tool_result_transaction(
    home: &str,
    sessions: &std::path::Path,
    proof: &str,
    id: &str,
) -> std::io::Result<()> {
    use super::artifact::publish_tool_result;
    use std::os::windows::fs::OpenOptionsExt;
    let digest = |mut input: &[u8]| hex(crate::directory::hash_config_source(&mut input).unwrap());
    let call = "event/한글";
    let key = digest(call.as_bytes())[..32].to_owned();
    let folder = sessions.join(id);
    let results = folder.join("tool-results");
    let text = results.join(format!("{key}.txt"));
    let meta = results.join(format!("{key}.json"));
    let identity = |path: &std::path::Path, dir: bool| {
        if !path.exists() {
            return String::new();
        }
        let handle = open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            OPEN_REPARSE | if dir { 0x02000000 } else { 0 },
        )
        .unwrap();
        if dir {
            admission::identity_key(admission::identity(&handle).unwrap())
        } else {
            super::replace::stamp(&handle).unwrap()
        }
    };
    let message = |body: &[u8], metadata: &[u8]| {
        let hash = digest(body);
        let prior = results.join(format!("{key}.txt.{hash}.pending"));
        format!(
            "tool-result-v1\n{proof}\n{}\n{}\n{key}\n{}\n{}\n{}\n{}\n{hash}\n{}",
            identity(&folder, true),
            identity(&results, true),
            identity(&text, false),
            identity(&meta, false),
            identity(&prior, false),
            body.len(),
            digest(metadata)
        )
    };
    let body = "hello\0한글\n🙂".as_bytes();
    let original = message(body, b"one");
    let denied = || panic!("invalid grant");
    assert_eq!(
        publish_tool_result(home, &original, "other", body, b"one", denied),
        b'X'
    );
    assert_eq!(
        publish_tool_result(home, &original, call, body, b"one", || false),
        b'X'
    );
    assert_eq!(fs::read_dir(&results)?.count(), 0);
    let create = message(body, b"one");
    assert_eq!(
        publish_tool_result(home, &create, call, body, b"two", denied),
        b'X'
    );
    assert_eq!(
        publish_tool_result(home, &create, call, body, b"one", || true),
        b'C'
    );
    assert_eq!(fs::read(&text)?, body);
    assert_eq!(fs::read(&meta)?, b"one");
    assert_eq!(
        publish_tool_result(home, &create, call, body, b"one", denied),
        b'X'
    );
    let next = vec![b'a'; 5_000_000];
    let update = message(&next, b"two");
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(SHARE_READ)
        .open(&meta)?;
    assert!(matches!(
        publish_tool_result(home, &update, call, &next, b"two", || true),
        b'A' | b'B'
    ));
    drop(lock);
    assert_eq!(fs::read(&text)?, body);
    assert_eq!(fs::read(&meta)?, b"one");
    assert_eq!(fs::read_dir(&results)?.count(), 2);
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(SHARE_READ)
        .open(&text)?;
    assert_eq!(
        publish_tool_result(home, &update, call, &next, b"two", || true),
        b'C'
    );
    drop(lock);
    let pending = results.join(format!("{key}.txt.{}.pending", digest(&next)));
    assert_eq!(fs::read(&pending)?, next);
    assert_eq!(fs::read(&meta)?, b"two");
    assert_eq!(
        publish_tool_result(home, &message(&next, b"two"), call, &next, b"two", || true),
        b'C'
    );
    assert_eq!(fs::read(&text)?, next);
    assert!(!pending.exists());
    let empty = message(b"", b"empty");
    assert_eq!(
        publish_tool_result(home, &empty, call, b"", b"empty", || true),
        b'C'
    );
    assert!(fs::read(&text)?.is_empty());
    crate::faults::link_fixture_entry(&text, &results.join("alias"))?;
    assert_eq!(
        publish_tool_result(home, &message(body, b"x"), call, body, b"x", denied),
        b'X'
    );
    Ok(())
}

fn journal_transaction(
    home: &str,
    directory: &std::path::Path,
    proof: &str,
    id: &str,
    transcript_stamp: &str,
) -> std::io::Result<()> {
    use super::journal::settle_journal;
    use std::io::{self, Read, Write};
    let folder = directory.join(id);
    let journal = folder.join("turn-inflight.json");
    let transcript = directory.join(format!("{id}.jsonl"));
    let body = r#"{"v":1,"startedAt":42}"#;
    let hash = "dpRqDyAcPHO4CE1ORkegZBeVmtQSdkyPMX5VmxDsttE=";
    let put = |parent: &str, target: &str| {
        format!("journal-v1\n{proof}\n{parent}\n{target}\n22\n{hash}\n{body}")
    };
    let create = put("", "");
    let denied = || panic!("invalid journal");
    for invalid in [
        put("", "unknown"),
        put("unknown", ""),
        create.replace(id, r"..\another"),
    ] {
        assert_eq!(replace_configuration(home, &invalid, denied), b'X');
        assert!(!folder.exists());
    }
    assert_eq!(replace_configuration(home, &create, || true), b'C');
    assert_eq!(fs::read(&journal)?, body.as_bytes());
    assert_eq!(replace_configuration(home, &create, denied), b'X');
    let open = |path: &std::path::Path, flags| {
        open_absolute(
            &path.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            flags | OPEN_REPARSE,
        )
        .unwrap()
    };
    let folder_id =
        admission::identity_key(admission::identity(&open(&folder, 0x02000000)).unwrap());
    let stamp = || super::replace::stamp(&open(&journal, 0)).unwrap();
    let original = stamp();
    let update = put(&folder_id, &original);
    assert_eq!(replace_configuration(home, &update, || false), b'X');
    assert_eq!(stamp(), original);
    assert_eq!(replace_configuration(home, &update, || true), b'C');
    assert_eq!(replace_configuration(home, &update, denied), b'X');
    let retire = format!(
        "journal-retire-v1\n{proof}\n{folder_id}\n{}\n{transcript_stamp}",
        stamp()
    );
    let unavailable = |_: &[u8], _: &mut dyn Read| panic!("unverified recovery");
    for invalid in [
        retire.replace(&folder_id, ""),
        retire.replace(&folder_id, "stale"),
        retire.replace(id, "other"),
        retire.replace(&stamp(), &original),
        retire.replace(transcript_stamp, "stale"),
        format!("{retire}\n"),
        create,
    ] {
        assert!(!settle_journal(home, &invalid, unavailable));
        assert_eq!(fs::read(&journal)?, body.as_bytes());
    }
    let mut visited = false;
    assert!(!settle_journal(home, &retire, |pending, committed| {
        visited = true;
        assert_eq!(pending, body.as_bytes());
        assert_eq!(io::copy(committed, &mut io::sink()).unwrap(), 1_048_594);
        for target in [&transcript, &journal] {
            assert_eq!(
                fs::write(target, b"lost").unwrap_err().raw_os_error(),
                Some(32)
            );
        }
        assert!(crate::faults::move_fixture_entry(&folder, &directory.join("swapped")).is_err());
        false
    }));
    assert!(visited && journal.is_file());
    assert!(!settle_journal(home, &retire, |_, committed| {
        committed.read_exact(&mut [0u8; 16]).unwrap();
        true // A prefix cannot authorize retirement.
    }));
    assert!(journal.is_file());
    assert!(settle_journal(home, &retire, |pending, committed| {
        pending == body.as_bytes() && io::copy(committed, &mut io::sink()).unwrap() == 1_048_594
    }));
    assert!(!journal.exists() && folder.is_dir());
    assert_eq!(fs::metadata(&transcript)?.len(), 1_048_594);
    assert!(!settle_journal(home, &retire, unavailable));
    // A journal the saved history has dealt with, or one a new turn meets,
    // is settled by its exact identity without reading the transcript.
    let previous = folder.join("turn-inflight.previous.json");
    for kind in ["folded", "aside", "aside"] {
        assert_eq!(
            replace_configuration(home, &put(&folder_id, ""), || true),
            b'C'
        );
        let kind = format!("journal-{kind}-v1");
        let stale = retire.replace("journal-retire-v1", &kind);
        assert!(!settle_journal(home, &stale, unavailable));
        assert!(journal.is_file());
        let exact = stale.replace(stale.split('\n').nth(6).unwrap(), &stamp());
        assert!(settle_journal(home, &exact, unavailable));
        assert!(!journal.exists());
        assert_eq!(previous.is_file(), kind.contains("aside"));
    }
    assert_eq!(fs::read(&previous)?, body.as_bytes());
    // Keep the evidence under the fixture root, outside the stage-leak check.
    crate::faults::move_fixture_entry(&previous, &directory.join("previous-journal"))?;
    assert_eq!(
        replace_configuration(home, &put(&folder_id, ""), || true),
        b'C'
    );
    let hash = "94LuLaVb2FVp9xoIh5urrpByS0w2PUI9ji2S1A8JMMI=";
    let stream = format!(
        "journal-stream-v1\n{proof}\n{folder_id}\n{}\n1048660\n{hash}",
        stamp()
    );
    let chunks = || {
        [
            br#"{"v":1,"startedAt":42,"partial":{"messageId":"p","content":""#.to_vec(),
            vec![b'x'; 1 << 20],
            vec![0xed, 0x95],
            b"\x9c\xea\xb8\x80\",\"updatedAt\":43}}".to_vec(),
        ]
        .into_iter()
    };
    assert_eq!(replace_configuration(home, &stream, denied), b'X');
    let oversized = stream.replace("1048660", "33554433");
    let unread = std::iter::from_fn(|| panic!("oversized stream"));
    assert_eq!(
        replace_session_stream(home, &oversized, unread, denied),
        b'X'
    );
    let damaged = stream.replace(hash, &"0".repeat(44));
    assert_eq!(
        replace_session_stream(home, &damaged, chunks(), denied),
        b'X'
    );
    let aborted = chunks().chain(std::iter::once(Vec::new()));
    assert_eq!(replace_session_stream(home, &stream, aborted, denied), b'X');
    assert_eq!(
        replace_session_stream(home, &stream, chunks(), || false),
        b'X'
    );
    assert_eq!(fs::read(&journal)?, body.as_bytes());
    assert_eq!(fs::read_dir(&folder)?.count(), 1);
    assert_eq!(
        replace_session_stream(home, &stream, chunks(), || true),
        b'C'
    );
    assert_eq!(fs::read(&journal)?, chunks().flatten().collect::<Vec<_>>());
    assert_eq!(fs::read_dir(&folder)?.count(), 1);
    assert_eq!(fs::metadata(&transcript)?.len(), 1_048_594);
    // A normal 32+ MiB transcript and a writer-owned 128+ MiB transcript
    // must both be readable without changing or replacing either original.
    let mut row = vec![b'x'; 64 * 1024];
    row[..9].copy_from_slice(b"{\"text\":\"");
    let end = row.len();
    row[end - 3..].copy_from_slice(b"\"}\n");
    for rows in [513u64, 2049] {
        let mut out = fs::OpenOptions::new().append(true).open(&transcript)?;
        let mut len = out.metadata()?.len();
        while len < rows * row.len() as u64 {
            out.write_all(&row)?;
            len += row.len() as u64;
        }
        out.sync_all()?;
        drop(out);
        let version = || super::replace::stamp(&open(&transcript, 0)).unwrap();
        let sealed = version();
        let message = format!(
            "journal-retire-v1\n{proof}\n{folder_id}\n{}\n{sealed}",
            stamp()
        );
        assert!(settle_journal(home, &message, |_, committed| {
            io::copy(committed, &mut io::sink()).unwrap() == len
        }));
        assert_eq!(version(), sealed);
        assert_eq!(fs::metadata(&transcript)?.len(), len);
        assert!(!journal.exists());
        assert_eq!(
            replace_configuration(home, &put(&folder_id, ""), || true),
            b'C'
        );
    }
    fs::OpenOptions::new()
        .write(true)
        .open(&journal)?
        .set_len(32 * 1024 * 1024 + 1)?;
    let oversized = format!(
        "journal-retire-v1\n{proof}\n{folder_id}\n{}\n{}",
        stamp(),
        super::replace::stamp(&open(&transcript, 0)).unwrap()
    );
    assert!(!settle_journal(home, &oversized, unavailable));
    assert_eq!(fs::metadata(&journal)?.len(), 32 * 1024 * 1024 + 1);
    Ok(())
}

// Drive the same protocol on the ordinary scratch file and the CI-owned
// legacy file. The caller creates an isolated, single-row fixture.
fn transcript_lifecycle(dir: &std::path::Path, id: &str) {
    use super::{append::append_session, journal::settle_journal, replace::stamp};
    let home = dir.parent().unwrap();
    let open = |p: &std::path::Path| {
        open_absolute(
            &p.as_os_str().encode_wide().collect::<Vec<_>>(),
            super::handles::READ_ONLY,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap()
    };
    let version = |p: &std::path::Path| stamp(&open(p)).unwrap();
    let key = |p: &std::path::Path| admission::identity_key(admission::identity(&open(p)).unwrap());
    let user = Identity::current().unwrap();
    let sid = String::from_utf16(&user.principal().unwrap()).unwrap();
    let proof = format!("{sid}\n{}\n{}\n{id}", key(home), key(dir));
    let home = hex(home.as_os_str().encode_wide().flat_map(u16::to_le_bytes));
    let source = dir.join(format!("{id}.jsonl"));
    let marker = dir.join(format!(".{id}.deleted"));
    let metadata = dir.join(format!("{id}.meta.json"));
    let folder = dir.join(id);
    let inflight = folder.join("turn-inflight.json");
    let stamp = || version(&source);
    assert_eq!(fs::read(&source).unwrap(), b"\n");
    let descriptor =
        |path: &std::path::Path| super::handles::read_descriptor(&open(path)).unwrap().1;
    let before = descriptor(&source);
    let folder_before = descriptor(&folder);
    let metadata_before = descriptor(&metadata);
    let journal_before = descriptor(&inflight);
    for item in [&folder_before, &metadata_before, &journal_before] {
        assert!(item.owner == before.owner);
    }
    let body = "{\"text\":\"\u{d55c}\u{ae00}\"}\n{}\n";
    let hash = "ucgOFWG1duafT/BW1Ig2dD9/5dO4mRPflVCr2Ntq5/A=";
    let append = format!(
        "append-v1\n{proof}\n{}\n1\n{}\n{hash}\n{body}",
        stamp(),
        body.len()
    );
    assert!(append_session(&home, &append, || false).is_none());
    assert!(append_session(&home, &append, || true).is_some());
    let send = |request: &str, allow: bool| replace_configuration(&home, request, || allow);
    let touch = format!("touch-v1\n{proof}\n{}\nbump", stamp());
    assert_eq!(send(&touch, false), b'X');
    assert_eq!(send(&touch, true), b'C');
    let retire = format!(
        "journal-retire-v1\n{proof}\n{}\n{}\n{}",
        key(&folder),
        version(&inflight),
        stamp()
    );
    let mut compared = false;
    assert!(!settle_journal(&home, &retire, |data, _| {
        compared = true;
        assert_eq!(data, br#"{"v":1,"startedAt":7}"#);
        false
    }));
    assert!(compared);
    let journal = || {
        format!(
            "journal-v1\n{proof}\n{}\n{}\n22\ndpRqDyAcPHO4CE1ORkegZBeVmtQSdkyPMX5VmxDsttE=\n{{\"v\":1,\"startedAt\":42}}",
            key(&folder),
            version(&inflight)
        )
    };
    let other = dir.join(format!("{id}.linked"));
    crate::faults::link_fixture_entry(&inflight, &other).unwrap();
    assert_eq!(send(&journal(), true), b'X');
    crate::faults::unlink_fixture_entry(&other).unwrap();
    assert_eq!(send(&journal(), false), b'X');
    assert!(journal_before == descriptor(&inflight));
    assert_eq!(fs::read(&inflight).unwrap(), br#"{"v":1,"startedAt":7}"#);
    assert_eq!(send(&journal(), true), b'C');
    assert!(descriptor(&inflight).owner == Some(user.sid.clone()));
    assert!(folder_before == descriptor(&folder));
    let folded = format!(
        "journal-folded-v1\n{proof}\n{}\n{}\n{}",
        key(&folder),
        version(&inflight),
        stamp()
    );
    assert!(settle_journal(&home, &folded, |_, _| panic!(
        "unexpected comparison"
    )));
    assert!(!inflight.exists());
    let checkpoints = super::archive_publish::exercise_private_archive(&home, dir, &proof, id);
    let mark = format!("session-marker-v1\n{proof}\nmark\n\n{}", stamp());
    assert_eq!(send(&mark, false), b'X');
    assert!(!marker.exists());
    assert_eq!(send(&mark, true), b'C');
    // Recovery finds a live transcript and must only clear its own marker.
    let clear = format!(
        "session-marker-v1\n{proof}\nclear\n{}\n{}",
        version(&marker),
        stamp()
    );
    assert_eq!(send(&clear, true), b'C');
    assert_eq!(send(&mark, true), b'C');
    let delete = || {
        format!(
            "session-delete-v1\n{proof}\n{}\n{checkpoints}\n\n{}\n{}",
            version(&marker),
            version(&metadata),
            stamp()
        )
    };
    crate::faults::link_fixture_entry(&metadata, &other).unwrap();
    assert_eq!(send(&delete(), true), b'X');
    crate::faults::unlink_fixture_entry(&other).unwrap();
    assert_eq!(send(&delete(), false), b'X');
    assert_eq!(fs::read(&metadata).unwrap(), b"{}");
    assert!(metadata_before == descriptor(&metadata));
    assert_eq!(fs::read(&source).unwrap(), format!("\n{body}").as_bytes());
    assert!(before == super::handles::read_descriptor(&open(&source)).unwrap().1);
    assert_eq!(send(&delete(), true), b'C');
    assert!(!source.exists() && !metadata.exists());
    assert_eq!(send(&clear, true), b'X');
    let retire = format!("session-marker-v1\n{proof}\nclear\n{}\n", version(&marker));
    assert_eq!(send(&retire, true), b'C');
    assert!(!marker.exists());
}

// The hosted owner differential creates a new isolated fixture.
// It exercises the real owner SID, not a non-elevated token.
#[test]
#[ignore = "requires the hosted owner fixture"]
fn hosted_transcript_owners() {
    use super::{
        handles::{READ_ONLY, read_descriptor},
        replace::SessionDataOwner,
        root::ADMINISTRATORS,
    };
    for (key, expected) in [
        ("AVE_CI_OWNER_CLAIM_DIFFERENTIAL", "1"),
        ("GITHUB_ACTIONS", "true"),
        ("RUNNER_ENVIRONMENT", "github-hosted"),
    ] {
        assert_eq!(std::env::var(key).as_deref(), Ok(expected));
    }
    let user = Identity::current().unwrap();
    assert!(user.administrator);
    let folder = PathBuf::from(std::env::var_os("AVE_CI_TRANSCRIPT_DIR").unwrap());
    let id = std::env::var("AVE_CI_TRANSCRIPT_ID").unwrap();
    assert!(super::replace::valid_session_id(&id));
    let temp = PathBuf::from(std::env::var_os("RUNNER_TEMP").unwrap())
        .canonicalize()
        .unwrap();
    let expected = temp
        .join(format!("ave-owner-claim-{}", id.replace('-', "")))
        .join("profile")
        .join("sessions");
    assert!(folder.canonicalize().unwrap() == expected);
    let legacy = format!("{id}.jsonl");
    let parent = open_absolute(
        &folder.as_os_str().encode_wide().collect::<Vec<_>>(),
        READ_ONLY,
        SHARE_ALL,
        0x02000000 | OPEN_REPARSE,
    )
    .unwrap();
    let acl = super::replace::private(&parent, &user).unwrap();
    let creation = Creation::new(&user.sid).unwrap();
    let mut control = None;
    for (name, owner) in [
        ("control.jsonl", user.sid.as_slice()),
        (legacy.as_str(), ADMINISTRATORS),
    ] {
        let file = creation
            .relative(
                &HomeOpen {
                    access: READ_ONLY,
                    share: SHARE_ALL,
                    disposition: OPEN,
                    directory: false,
                    no_reparse: true,
                },
                &parent,
                &ascii(name),
                false,
                "Missing owner fixture",
            )
            .unwrap()
            .unwrap();
        let descriptor = read_descriptor(&file).unwrap().1;
        assert!(descriptor.owner.as_deref() == Some(owner));
        if let Some(expected) = &control {
            assert!(&descriptor.dacl == expected);
            assert!(super::replace::private_acl(descriptor, &user, Some((&acl, false))).is_err());
        } else {
            control = Some(descriptor.dacl);
        }
        let proof = SessionDataOwner::default();
        proof.verify(&file, &user, &acl).unwrap();
        proof.verify(&file, &user, &acl).unwrap();
    }
    drop(super::replace::open_directory(&creation, &parent, ".checkpoints", true).unwrap());
    drop(parent);
    transcript_lifecycle(&folder, &id);
}
