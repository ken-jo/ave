use super::{
    admission, boot::recover_configuration_marker, configuration::commit_configuration,
    handles::Creation, identity::Identity, recovery, replace::replace_configuration,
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
    drop(pin);
    assert!(ProfilePin::acquire(&root, &units).is_some());
    fs::write(&mutex, b"unexpected")?;
    assert!(ProfilePin::acquire(&root, &units).is_none());
    fs::write(&mutex, b"")?;
    crate::faults::link_fixture_entry(&mutex, &runtime.join("alias"))?;
    assert!(ProfilePin::acquire(&root, &units).is_none());
    crate::faults::remove_fixture_tree(&path)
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
    let checkpoints = directory.join(".checkpoints");
    fs::create_dir(&checkpoints)?;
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
    assert!(stages().is_empty());
    Ok(())
}
