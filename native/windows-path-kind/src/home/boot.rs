use super::{
    admission::{full_path, identity, identity_key},
    boundary::{BOUNDARIES, add_system},
    descriptor::*,
    handles::*,
    identity::Identity,
    inheritance::{grants_system, stale_workspace, workspace_acl},
    managed::configuration_acl,
    recovery::{NOTICE_MARKER, marker_matches, open},
    root::{ADMINISTRATORS, private_acl},
};
use crate::{directory::discard_home_entry, windows::*};

const WIRE: &str = r#"{"version":1,"operation":""#;
const CONFIGURATION_MARKER: &str = ".ave-config-migrated";
const OPEN_IF: u32 = 3;
const BACKUP_SEMANTICS: u32 = 0x02000000;
const WRITE_DIRECTORY_DACL: u32 = 0x00160080;

enum Operation<'a> {
    Create(Option<&'a str>),
    CreateSessionChild(&'a str),
    Recover,
    Acknowledge(&'a str),
    Upgrade(bool),
}

fn parse(request: &str) -> Option<(&str, Vec<u16>, Operation<'_>)> {
    let (verb, rest) = request.strip_prefix(WIRE)?.split_once('"')?;
    let (path, rest) = rest.strip_prefix(r#","path":""#)?.split_once('"')?;
    if path.is_empty() || path.len() % 4 != 0 || path.len() / 4 > 32767 {
        return None;
    }
    let path: Vec<u16> = decode_hex(&ascii(path), path.len() / 2)?
        .chunks_exact(2)
        .map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
        .collect();
    if path.contains(&0) {
        return None;
    }
    let operation = match (verb, rest) {
        ("create-private-directory", "}") => Operation::Create(None),
        ("create-private-directory" | "create-session-child", fields) => {
            let key = fields
                .strip_prefix(r#","parent":""#)?
                .strip_suffix(r#""}"#)?;
            let (volume, file) = key.strip_prefix("0x")?.split_once(":0x")?;
            if volume.len() != 16
                || file.len() != 32
                || ![volume, file].into_iter().all(|part| {
                    part.bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
                })
            {
                return None;
            }
            if verb == "create-session-child" {
                Operation::CreateSessionChild(key)
            } else {
                Operation::Create(Some(key))
            }
        }
        ("recover-configuration-marker", "}") => Operation::Recover,
        ("acknowledge-home-repair", fields) => {
            let name = fields.strip_prefix(r#","name":""#)?.strip_suffix(r#""}"#)?;
            Operation::Acknowledge(BOUNDARIES.into_iter().find(|entry| *entry == name)?)
        }
        ("upgrade-legacy-directory", r#","elevated":true}"#) => Operation::Upgrade(true),
        ("upgrade-legacy-directory", r#","elevated":false}"#) => Operation::Upgrade(false),
        _ => return None,
    };
    Some((verb, path, operation))
}

pub(crate) fn run(args: &[Vec<u16>]) -> u8 {
    if !args.is_empty() {
        return 2;
    }
    let mut bytes = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        match read(input(), &mut buffer) {
            Ok(0) | Err(109) => break,
            Ok(count) if bytes.len() + count <= 132_000 => {
                bytes.extend_from_slice(&buffer[..count])
            }
            _ => return 2,
        }
    }
    let Some((verb, path, operation)) = std::str::from_utf8(&bytes).ok().and_then(parse) else {
        return 2;
    };
    let output = reply(verb, transact(&path, operation));
    if write_all(unsafe { GetStdHandle(STDOUT) }, output.as_bytes()).is_err() {
        return 3;
    }
    0
}

fn reply(verb: &str, result: Result<&'static str>) -> String {
    let code = match result {
        Ok(code) => code,
        Err(error) => error.category.text(),
    };
    format!(
        "{{\"version\":1,\"operation\":\"{verb}\",\"rows\":[\"{code}\",\"complete\"]}}{STDOUT_LINE_ENDING}"
    )
}

/// Only the post-lock migration owner can repair a marker. Keep every other
/// boot operation, including initial directory creation, out of this service.
#[allow(dead_code)]
pub fn recover_configuration_marker(home_hex: &str, input: &str) -> Option<String> {
    if input.len() > 132_000 {
        return None;
    }
    let (verb, path, Operation::Recover) = parse(input)? else {
        return None;
    };
    if !super::configuration::bound_home(home_hex, &path) {
        return None;
    }
    let recover = || {
        let user = Identity::current().map_err(Error::system("Windows identity is unavailable"))?;
        let creation = Creation::new(&user.sid)?;
        let chain = super::admission::pin_existing(&path, &user)?;
        chain.verify()?;
        recover_marker(chain.home(), &creation, &user)
    };
    Some(reply(verb, recover()))
}

fn transact(path: &[u16], operation: Operation<'_>) -> Result<&'static str> {
    let mut user = Identity::current().map_err(Error::system("Windows identity is unavailable"))?;
    if let Operation::Upgrade(elevated) = operation {
        user.administrator = elevated;
    }
    let creation = Creation::new(&user.sid)?;
    let path = full_path(path)?;
    let split = path
        .iter()
        .rposition(|unit| *unit == 92)
        .ok_or("Directory path is invalid")?;
    let leaf = &path[split + 1..];
    if leaf.is_empty() {
        return Err("Directory path is invalid".into());
    }
    let expected = match operation {
        Operation::Create(expected) => expected,
        Operation::CreateSessionChild(key) => Some(key),
        _ => None,
    };
    let (access, share, flags) = if expected.is_some() {
        (0x00100081, PINNED_SHARE, BACKUP_SEMANTICS | OPEN_REPARSE)
    } else {
        (0x00100001, SHARE_ALL, BACKUP_SEMANTICS)
    };
    let parent = open_absolute(
        &path[..if split == 2 { 3 } else { split }],
        access,
        share,
        flags,
    )
    .map_err(Error::system("Directory parent handle could not be opened"))?;
    if let Some(expected) = expected {
        if attributes(&parent)? & REPARSE != 0 || identity_key(identity(&parent)?) != expected {
            return Ok("parent-changed");
        }
    }
    let (access, share) = if matches!(operation, Operation::Recover) {
        (READ_ONLY, SHARE_ALL)
    } else {
        (MUTABLE, PINNED_SHARE)
    };
    let options = HomeOpen {
        access,
        share,
        disposition: match operation {
            Operation::CreateSessionChild(_) => CREATE,
            Operation::Create(_) => OPEN_IF,
            _ => OPEN,
        },
        directory: true,
        no_reparse: true,
    };
    let opened = creation.relative(
        &options,
        &parent,
        leaf,
        true,
        "Directory permission handle could not be opened",
    );
    // FILE_CREATE identifies a concurrent creator without opening or
    // changing that directory. Never confuse a failed ACL read-back with it.
    if matches!(operation, Operation::CreateSessionChild(_))
        && matches!(&opened, Err(error) if error.status == Some(0xc0000035u32 as i32))
    {
        return Ok("already-exists");
    }
    let Some(home) = opened? else {
        return match operation {
            Operation::Create(Some(_)) => Ok("target-absent"),
            Operation::Recover => Ok("uncommitted"),
            _ => Err("Directory does not exist".into()),
        };
    };
    match operation {
        Operation::Create(_) | Operation::CreateSessionChild(_) => {
            if !protected(&home, &user, true)? {
                return Err(Error::classified(
                    Category::ReadBack,
                    "Home protection is unverified after create",
                ));
            }
            Ok("verified")
        }
        Operation::Recover => recover_marker(&home, &creation, &user),
        Operation::Acknowledge(name) => acknowledge(&home, &creation, &user, name),
        Operation::Upgrade(_) => upgrade(&home, &creation, &user),
    }
}

fn owned(raw: &Snapshot, user: &Identity) -> bool {
    raw.owner.as_deref() == Some(&user.sid)
        || (user.administrator && raw.owner.as_deref() == Some(ADMINISTRATORS))
}

fn protected(dir: &Handle, user: &Identity, root: bool) -> Result<bool> {
    let (_, raw) = read_descriptor(dir)?;
    if !owned(&raw, user) || raw.control & DACL_PROTECTED == 0 {
        return Ok(false);
    }
    let Dacl::Present(acl) = &raw.dacl else {
        return Ok(false);
    };
    configuration_acl(acl, &user.sid, root).ok_or("Directory security is invalid".into())
}

fn open_boot_marker(creation: &Creation, directory: &Handle, name: &str) -> Result<Option<Handle>> {
    // Keep the verified entry and its bytes stable until disposition.
    let options = HomeOpen {
        access: MUTABLE,
        share: SHARE_READ,
        disposition: OPEN,
        directory: false,
        no_reparse: true,
    };
    creation.relative(
        &options,
        directory,
        &ascii(name),
        false,
        "Directory permission handle could not be opened",
    )
}

fn recover_marker(home: &Handle, creation: &Creation, user: &Identity) -> Result<&'static str> {
    if !protected(home, user, true)? {
        return Err(Error::classified(
            Category::ReadBack,
            "Configuration home protection is unverified",
        ));
    }
    let Some(directory) = open(creation, home, &ascii("config"), OPEN, true, true, true)? else {
        return Ok("uncommitted");
    };
    if !protected(&directory, user, false)? {
        return Err(Error::classified(
            Category::ReadBack,
            "Configuration boundary protection is unverified",
        ));
    }
    let Some(marker) = open_boot_marker(creation, &directory, CONFIGURATION_MARKER)? else {
        return Ok("uncommitted");
    };
    if attributes(&marker)? & (REPARSE | DIRECTORY) != 0 {
        return Err("Configuration marker is not a regular file".into());
    }
    if marker_matches(&marker)? {
        return Ok("committed");
    }
    if !discard_home_entry(&marker) {
        return Err("Configuration marker recovery failed".into());
    }
    Ok("uncommitted")
}

fn acknowledge(
    home: &Handle,
    creation: &Creation,
    user: &Identity,
    name: &str,
) -> Result<&'static str> {
    if !protected(home, user, true)? {
        return Err(Error::classified(
            Category::ReadBack,
            "Notice home protection is unverified",
        ));
    }
    let boundary = open(creation, home, &ascii(name), OPEN, true, true, true)?
        .ok_or("Notice boundary protection is unverified")?;
    if !protected(&boundary, user, false)? {
        return Err(Error::classified(
            Category::ReadBack,
            "Notice boundary protection is unverified",
        ));
    }
    if let Some(marker) = open_boot_marker(creation, &boundary, NOTICE_MARKER)? {
        if marker_matches(&marker)? && !discard_home_entry(&marker) {
            return Err("Notice acknowledgment failed".into());
        }
    }
    Ok("acknowledged")
}

fn upgrade(home: &Handle, creation: &Creation, user: &Identity) -> Result<&'static str> {
    let (_, raw) = read_descriptor(home)?;
    let Dacl::Present(acl) = &raw.dacl else {
        return Ok("unchanged");
    };
    let private = private_acl(&user.sid);
    let [own, system] = private.aces.as_slice() else {
        unreachable!()
    };
    let legacy = |aces: &[RawAce]| matches!(aces, [grant] if grant == own);
    let current = |aces: &[RawAce]| {
        matches!(aces, [first, second] if
        (first == own && second == system) || (first == system && second == own))
    };
    if !owned(&raw, user)
        || raw.control & DACL_PROTECTED == 0
        || !(legacy(&acl.aces) || current(&acl.aces))
    {
        return Ok("unchanged");
    }
    if legacy(&acl.aces) {
        add_system(home, user)?;
    }
    let options = HomeOpen {
        access: WRITE_DIRECTORY_DACL,
        share: SHARE_ALL,
        disposition: OPEN,
        directory: true,
        no_reparse: true,
    };
    let Some(homes) = creation.relative(
        &options,
        home,
        &ascii("homes"),
        false,
        "Sandbox HOME parent inheritance could not be reset",
    )?
    else {
        return Ok("upgraded");
    };
    let (_, raw) = read_descriptor(&homes)?;
    let Dacl::Present(acl) = &raw.dacl else {
        return Err("Sandbox HOME parent inheritance could not be reset".into());
    };
    if !owned(&raw, user) {
        return Err("Sandbox HOME parent inheritance could not be reset".into());
    }
    let was_protected = raw.control & DACL_PROTECTED != 0;
    if was_protected {
        if current(&acl.aces) {
            return Ok("upgraded");
        }
        if !legacy(&acl.aces) {
            return Ok("homes-invalid");
        }
    }
    let system =
        matches!(read_descriptor(home)?.1.dacl, Dacl::Present(parent) if grants_system(&parent));
    if !was_protected && !stale_workspace(acl, &user.sid, system) {
        return Ok("upgraded");
    }
    let empty = RawAcl {
        revision: 2,
        aces: Vec::new(),
    };
    let replacement = workspace_acl(if was_protected { &empty } else { acl }, &user.sid, system);
    write_acl(
        &homes,
        &replacement,
        DACL_AUTO_INHERITED,
        "Inheritance reset failed: homes",
    )?;
    let (_, readback) = read_descriptor(&homes)?;
    if !matches!(&readback.dacl, Dacl::Present(acl) if
        !stale_workspace(acl, &user.sid, was_protected || system)
        && (!was_protected || (acl.aces.len() == 2 && readback.control & DACL_PROTECTED == 0)))
    {
        return Err(Error::classified(
            Category::ReadBack,
            "Inheritance reset is unverified: homes",
        ));
    }
    Ok("upgraded")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::faults::{move_fixture_entry, remove_fixture_directory};

    #[test]
    fn marker_verification_holds_the_entry_through_disposition() -> std::io::Result<()> {
        let Some(scratch) = std::env::var_os("AVE_TEST_TMP_ROOT") else {
            return Ok(());
        };
        let scratch = std::path::PathBuf::from(scratch);
        assert!(scratch.is_absolute());
        let fixture = scratch.join(format!(
            "boot-marker-{}-{}",
            std::process::id(),
            super::super::recovery::unique_suffix().unwrap()
        ));
        std::fs::create_dir(&fixture)?;
        let path = fixture.join(CONFIGURATION_MARKER);
        let moved = fixture.join("moved-marker");
        std::fs::write(&path, b"ave-home-boundary-v1")?;

        // Verify the fixture can be renamed when no operation holds the entry.
        move_fixture_entry(&path, &moved)?;
        move_fixture_entry(&moved, &path)?;
        std::fs::write(&path, b"changed marker bytes")?;
        std::fs::write(&path, b"ave-home-boundary-v1")?;

        let user = Identity::current().unwrap();
        let creation = Creation::new(&user.sid).unwrap();
        let parent = open_absolute(
            &fixture.to_string_lossy().encode_utf16().collect::<Vec<_>>(),
            0x00100001,
            PINNED_SHARE,
            BACKUP_SEMANTICS | OPEN_REPARSE,
        )
        .unwrap();
        let marker = open_boot_marker(&creation, &parent, CONFIGURATION_MARKER)
            .unwrap()
            .unwrap();
        assert!(marker_matches(&marker).unwrap());
        let destination = path.clone();
        let write =
            std::thread::spawn(move || std::fs::write(destination, b"changed marker bytes"))
                .join()
                .unwrap();
        assert_eq!(write.unwrap_err().raw_os_error(), Some(32));
        // A second caller requests a rename while the verified marker is still held.
        let source = path.clone();
        let target = moved.clone();
        let rename = std::thread::spawn(move || move_fixture_entry(&source, &target))
            .join()
            .unwrap();
        assert_eq!(rename.unwrap_err().raw_os_error(), Some(32));
        assert!(discard_home_entry(&marker));
        drop(marker);
        assert!(!path.exists());
        assert!(!moved.exists());
        drop(parent);
        remove_fixture_directory(&fixture)
    }
}
