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
    crate::faults::remove_fixture_tree(&path)
}
