//! A private request prepares one relative rename. The owner can revoke it
//! until it sends the grant. No document bytes or paths appear on argv.
use super::{
    admission,
    configuration::{borrowed_file, digest},
    descriptor::{DACL_PROTECTED, Dacl, RawAcl, Snapshot},
    handles::*,
    identity::Identity,
    inheritance::inherited_acl,
    recovery::{marker_matches, unique_suffix},
    root::Root,
};
use crate::{
    directory::{discard_home_entry, rename_home_entry},
    windows::*,
};

const REFUSED: &str = "Configuration replacement refused";

fn require(current: bool) -> Result<()> {
    if current { Ok(()) } else { Err(REFUSED.into()) }
}

pub(super) fn private_acl(
    descriptor: Snapshot,
    user: &Identity,
    inherited: Option<(&RawAcl, bool)>,
) -> Result<RawAcl> {
    let private = match Root::classify(&descriptor, &user.sid) {
        Root::Strict => true,
        Root::Protected { foreign, .. } => foreign.is_empty(),
        _ => false,
    };
    let Dacl::Present(acl) = descriptor.dacl else {
        return Err(REFUSED.into());
    };
    if !private {
        // Sessions created by the host inherit their parent ACL. Accept only
        // the exact inheritance of an already verified private parent.
        let (parent, directory) = inherited.ok_or(REFUSED)?;
        let mut expected = inherited_acl(parent, directory, Some(&user.sid));
        // Repair can issue the same two full grants in SYSTEM-first order.
        // Never reorder deny entries or accept an additional principal.
        if acl != expected
            && expected.aces.len() == 2
            && expected
                == inherited_acl(
                    &super::root::private_acl(&user.sid),
                    directory,
                    Some(&user.sid),
                )
        {
            expected.aces.swap(0, 1);
        }
        require(
            descriptor.owner.as_deref() == Some(user.sid.as_slice())
                && descriptor.control & DACL_PROTECTED == 0
                && !acl.aces.is_empty()
                && acl == expected,
        )?;
    }
    Ok(acl)
}

pub(super) fn private(handle: &Handle, user: &Identity) -> Result<RawAcl> {
    private_acl(admission::read(handle)?.1, user, None)
}

fn stamp(file: &Handle) -> Result<String> {
    let id = admission::identity_key(admission::identity(file)?);
    let clock = basic(file.raw()).map_err(Error::system(REFUSED))?.change;
    require(clock > 0)?;
    Ok(format!("{id}:0x{clock:016x}"))
}

fn regular(file: &Handle) -> Result<Legacy> {
    let facts = legacy(file.raw()).map_err(Error::system(REFUSED))?;
    require(facts.attributes & (DIRECTORY | REPARSE) == 0 && facts.links == 1)?;
    Ok(facts)
}

// The archive transfer has one short interval with two names for the
// original. Derive the only admissible second name from the session id and
// checkpoint number. Pin both directories across the grant and publication.
struct ArchivePair {
    root: Handle,
    folder: Handle,
    leaf: Vec<u16>,
}

impl ArchivePair {
    fn pin(sessions: &Handle, name: &str, number: &str, creation: &Creation) -> Result<Self> {
        let id = name.strip_suffix(".jsonl").ok_or(REFUSED)?;
        require(
            valid_session_id(id)
                && number.parse::<u64>().is_ok_and(|n| {
                    (1..=9_007_199_254_740_991).contains(&n) && n.to_string() == number
                }),
        )?;
        let open = |parent: &Handle, leaf: &str| -> Result<Handle> {
            creation
                .relative(
                    &HomeOpen {
                        access: READ_ONLY | TRAVERSE,
                        share: PINNED_SHARE,
                        disposition: OPEN,
                        directory: true,
                        no_reparse: true,
                    },
                    parent,
                    &ascii(leaf),
                    true,
                    REFUSED,
                )?
                .ok_or_else(|| REFUSED.into())
        };
        let root = open(sessions, ".checkpoints")?;
        let folder = open(&root, id)?;
        Ok(Self {
            root,
            folder,
            leaf: ascii(&format!("{number}.jsonl")),
        })
    }

    fn verify(
        &self,
        sessions: &RawAcl,
        user: &Identity,
        creation: &Creation,
        expected: &str,
    ) -> Result<()> {
        let root = private_acl(admission::read(&self.root)?.1, user, Some((sessions, true)))?;
        private_acl(admission::read(&self.folder)?.1, user, Some((&root, true)))?;
        let snapshot = creation
            .relative(
                &HomeOpen {
                    access: READ_ATTRIBUTES | SYNCHRONIZE,
                    share: SHARE_ALL,
                    disposition: OPEN,
                    directory: false,
                    no_reparse: true,
                },
                &self.folder,
                &self.leaf,
                false,
                REFUSED,
            )?
            .ok_or(REFUSED)?;
        require(stamp(&snapshot)? == expected)
    }
}

fn valid_stage(stage: &str, name: &str) -> bool {
    let Some(id) = stage
        .strip_prefix(&format!(".{name}."))
        .and_then(|v| v.strip_suffix(".tmp"))
    else {
        return false;
    };
    let Some((pid, uuid)) = id.split_once('.') else {
        return false;
    };
    !pid.is_empty()
        && pid.bytes().all(|b| b.is_ascii_digit())
        && uuid.len() == 36
        && uuid.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

const MAX_REQUEST: usize = 32767 * 4 + 2048;

const MAX_BODY_BYTES: usize = 1024 * 1024;

// Keep in sync with src/shared/session-id.ts. The suffix is added here,
// never supplied as a Windows path component by the host.
fn valid_session_id(id: &str) -> bool {
    if id.len() + ".jsonl".len() > 255 {
        return false;
    }
    let uuid = match id
        .strip_prefix("sub-")
        .or_else(|| id.strip_prefix("a2a-wire-"))
    {
        None => id,
        Some(rest) => {
            let Some((key, uuid)) = rest.split_once('-') else {
                return false;
            };
            if key.is_empty()
                || !key
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            {
                return false;
            }
            uuid
        }
    };
    uuid.len() == 36
        && uuid.bytes().enumerate().all(|(index, b)| match index {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || matches!(b, b'a'..=b'f'),
        })
}

fn validate_body(message: &str, body: &str, length: &str, hash: &str) -> Result<()> {
    require(
        (1..=MAX_BODY_BYTES).contains(&body.len())
            && message.len() - body.len() <= 2048
            && length == body.len().to_string()
            && hash.len() == 44
            && !body.contains('\0'),
    )
}

/// Only one grant can be spent, inside the same stack frame that holds the
/// verified handles. Never hand those handles to the transport.
#[allow(dead_code)] // The standalone helper obtains its grant from stdin.
pub fn replace_configuration(home_hex: &str, message: &str, grant: impl FnOnce() -> bool) -> u8 {
    replace(Some(home_hex), message, grant).unwrap_or(b'X')
}

enum Source<'a> {
    Staged { leaf: &'a str, id: &'a str },
    Owned(&'a [u8]),
}

fn replace(home_hex: Option<&str>, message: &str, grant: impl FnOnce() -> bool) -> Result<u8> {
    let session = message.starts_with("session-v1\n");
    let session_name;
    let (
        home,
        sid,
        root_stamp,
        directory_stamp,
        marker_stamp,
        name,
        target_stamp,
        length,
        hash,
        source,
    ) = if session || message.starts_with("permissions-v1\n") {
        // Only the private core has a launch-bound home. Neither body
        // variant accepts a path or a caller-selected stage.
        let home = home_hex.ok_or(REFUSED)?;
        let mut fields = message.splitn(if session { 9 } else { 7 }, '\n').skip(1);
        let mut next = || fields.next().ok_or(REFUSED);
        let (sid, root) = (next()?, next()?);
        let (directory, name) = if session {
            let (sessions, id) = (next()?, next()?);
            require(valid_session_id(id))?;
            session_name = format!("{id}.jsonl");
            (sessions, session_name.as_str())
        } else {
            ("", "permissions.json")
        };
        let (target, length, hash, body) = (next()?, next()?, next()?, next()?);
        validate_body(message, body, length, hash)?;
        require(if session {
            body.ends_with('\n')
        } else {
            body.trim().starts_with('{') && body.trim().ends_with('}')
        })?;
        (
            home,
            sid,
            root,
            directory,
            "",
            name,
            target,
            length,
            hash,
            Source::Owned(body.as_bytes()),
        )
    } else {
        require(
            (1..=MAX_REQUEST).contains(&message.len())
                && message.bytes().all(|byte| matches!(byte, b'\n' | 32..=126)),
        )?;
        let fields: [&str; 11] = message
            .splitn(12, '\n')
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| REFUSED)?;
        let [
            home,
            sid,
            root,
            config,
            marker,
            name,
            target,
            leaf,
            id,
            length,
            hash,
        ] = fields;
        require(
            matches!(name, "permissions.json" | "settings.json" | "policy.json")
                && valid_stage(leaf, name),
        )?;
        (
            home,
            sid,
            root,
            config,
            marker,
            name,
            target,
            length,
            hash,
            Source::Staged { leaf, id },
        )
    };
    let permissions = name == "permissions.json";
    require(!permissions || (directory_stamp.is_empty() && marker_stamp.is_empty()))?;
    require(!home.is_empty() && home.len() % 4 == 0 && home.len() / 4 <= 32767)?;
    let path = decode_hex(&ascii(home), home.len() / 2)
        .ok_or(REFUSED)?
        .chunks_exact(2)
        .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
        .collect::<Vec<_>>();
    match home_hex {
        Some(trusted) => require(super::configuration::bound_home(trusted, &path))?,
        None => require(!path.contains(&0) && path == admission::full_path(&path)?)?,
    }
    let user = Identity::current().map_err(Error::system(REFUSED))?;
    require(ascii(sid) == user.principal().map_err(Error::system(REFUSED))?)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let protected;
    let directory = if permissions {
        root
    } else {
        protected = creation
            .relative(
                &HomeOpen {
                    access: READ_ONLY | TRAVERSE,
                    share: PINNED_SHARE,
                    disposition: OPEN,
                    directory: true,
                    no_reparse: true,
                },
                root,
                &ascii(if session { "sessions" } else { "config" }),
                true,
                REFUSED,
            )?
            .ok_or(REFUSED)?;
        &protected
    };
    let (target_stamp, archive) = match target_stamp.split_once('@') {
        Some((stamp, number)) if session && !stamp.is_empty() => (
            stamp,
            Some(ArchivePair::pin(directory, name, number, &creation)?),
        ),
        Some(_) => return Err(REFUSED.into()),
        None => (target_stamp, None),
    };
    let open_file = |leaf: &str, access, share| {
        creation.relative(
            &HomeOpen {
                access,
                share,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            directory,
            &ascii(leaf),
            false,
            REFUSED,
        )
    };
    let marker = if marker_stamp.is_empty() {
        None
    } else {
        let handle = open_file(".ave-config-migrated", READ_ONLY, SHARE_READ)?.ok_or(REFUSED)?;
        regular(&handle)?;
        require(marker_matches(&handle)? && stamp(&handle)? == marker_stamp)?;
        Some(handle)
    };
    let verify = || -> Result<()> {
        chain.verify()?;
        let mut session_acl = None;
        if let Some(marker) = &marker {
            regular(marker)?;
            require(stamp(marker)? == marker_stamp)?;
        } else {
            let root_acl = private(root, &user)?;
            if session {
                session_acl = Some(private_acl(
                    admission::read(directory)?.1,
                    &user,
                    Some((&root_acl, true)),
                )?);
            }
        }
        if permissions || session {
            // A sibling log or workspace may change the root clock at any time.
            // Require the sealed object and freshly verify its DACL on each pass.
            require(admission::identity_key(admission::identity(root)?) == root_stamp)?;
            if session {
                require(
                    admission::identity_key(admission::identity(directory)?) == directory_stamp,
                )?;
            }
        } else {
            private(directory, &user)?;
            require(stamp(root)? == root_stamp && stamp(directory)? == directory_stamp)?;
        }
        let access = READ_ATTRIBUTES | SYNCHRONIZE | if session { READ_CONTROL } else { 0 };
        match open_file(name, access, SHARE_ALL)? {
            None => require(target_stamp.is_empty()),
            Some(handle) => {
                if let Some(pair) = &archive {
                    let facts = legacy(handle.raw()).map_err(Error::system(REFUSED))?;
                    require(facts.links == 2 && facts.attributes & (DIRECTORY | REPARSE) == 0)?;
                    pair.verify(
                        session_acl.as_ref().ok_or(REFUSED)?,
                        &user,
                        &creation,
                        target_stamp,
                    )?;
                } else {
                    regular(&handle)?;
                }
                if let Some(acl) = &session_acl {
                    private_acl(read_descriptor(&handle)?.1, &user, Some((acl, false)))?;
                }
                require(stamp(&handle)? == target_stamp)
            }
        }
    };
    let stage = match source {
        Source::Staged { leaf, id } => {
            let stage = open_file(leaf, READ_ONLY | DELETE, SHARE_READ)?.ok_or(REFUSED)?;
            let facts = regular(&stage)?;
            let created = basic(stage.raw()).map_err(Error::system(REFUSED))?.creation;
            let birth = (i128::from(created) - 116444736000000000) * 100;
            require(format!("{}:{}:{birth}", facts.volume, facts.index()) == id)?;
            stage
        }
        Source::Owned(_) => {
            verify()?;
            let prefix = if session {
                "session"
            } else {
                "permissions.json"
            };
            let leaf = ascii(&format!(".{prefix}.{}.tmp", unique_suffix()?));
            creation
                .relative(
                    &HomeOpen {
                        access: READ_ONLY | WRITE_DATA | DELETE,
                        share: 0,
                        disposition: CREATE,
                        directory: false,
                        no_reparse: true,
                    },
                    directory,
                    &leaf,
                    true,
                    REFUSED,
                )?
                .ok_or(REFUSED)?
        }
    };
    // Every error from this point, including a refused grant, must pass
    // through the same handle-only cleanup. A caller-owned stage stays its own.
    let check_stage = || -> Result<()> {
        regular(&stage)?;
        if matches!(source, Source::Owned(_)) {
            let (_, descriptor) = read_descriptor(&stage)?;
            require(matches!(
                Root::classify(&descriptor, &user.sid),
                Root::Strict
            ))?;
        }
        Ok(())
    };
    let commit = || -> Result<u8> {
        if let Source::Owned(body) = source {
            check_stage()?;
            write_all(stage.raw(), body).map_err(Error::system(REFUSED))?;
            flush(stage.raw()).map_err(Error::system(REFUSED))?;
            seek(stage.raw(), 0).map_err(Error::system(REFUSED))?;
        }
        require(
            size(stage.raw())
                .map_err(Error::system(REFUSED))?
                .to_string()
                == length,
        )?;
        require(digest(&mut borrowed_file(&stage))? == hash)?;
        verify()?;
        check_stage()?;
        require(grant())?;
        // Recheck authority and names after the round trip. Keep the verified
        // directory, marker and deny-write stage handles through the NT rename.
        check_stage()?;
        verify()?;
        Ok(
            match rename_home_entry(&stage, directory, &ascii(name), !target_stamp.is_empty()) {
                Ok(()) => b'C',
                Err(status) => match Error::nt(REFUSED)(status).win32 {
                    Some(32 | 33) => b'B',
                    Some(5) => b'A',
                    _ => b'F',
                },
            },
        )
    };
    let result = commit();
    if matches!(source, Source::Owned(_)) && !matches!(result, Ok(b'C')) {
        require(discard_home_entry(&stage))?;
    }
    result
}

// The owner closes the private input pipe on retirement. No request state,
// evidence, file handle or grant survives into the next transaction.
pub(super) fn run() -> u8 {
    let stdout = unsafe { GetStdHandle(STDOUT) };
    loop {
        let mut prefix = [0; 4];
        match read(input(), &mut prefix) {
            Ok(0) | Err(109) => return 0,
            Ok(count) if read_exact(input(), &mut prefix[count..]).is_ok() => (),
            _ => return 2,
        }
        let length = u32::from_le_bytes(prefix) as usize;
        if !(1..=MAX_REQUEST).contains(&length) {
            return 2;
        }
        let mut bytes = vec![0; length];
        if read_exact(input(), &mut bytes).is_err() || !bytes.is_ascii() {
            return 2;
        }
        let Ok(message) = std::str::from_utf8(&bytes) else {
            return 2;
        };
        let result = replace(None, message, || {
            let mut response = [0; 1];
            write_all(stdout, b"R").is_ok()
                && read_exact(input(), &mut response).is_ok()
                && response == *b"G"
        })
        .unwrap_or(b'X');
        if write_all(stdout, &[result]).is_err() {
            return 3;
        }
        if result != b'C' {
            return 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_standalone_protocol_has_no_permissions_body_authority() {
        let message =
            "permissions-v1\nS-1\nroot\n\n2\nRBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=\n{}";
        assert!(replace(None, message, || panic!("unbound request")).is_err());
    }

    #[test]
    fn only_the_core_accepts_session_bodies() {
        let message = "session-v1\nS-1\nr\nd\n12345678-1234-1234-1234-123456789abc\n\n1\nAb\n\n";
        assert!(replace(None, message, || panic!("unbound session")).is_err());
        let max = "x".repeat(MAX_BODY_BYTES);
        assert!(validate_body(&max, &max, "1048576", &"0".repeat(44)).is_ok());
        let too_large = format!("{max}\n");
        assert!(validate_body(&too_large, &too_large, "1048577", &"0".repeat(44)).is_err());
    }

    #[test]
    fn inherited_session_acl_requires_exact_parent_grants_and_owner() {
        let user = Identity::current().unwrap();
        let root = super::super::root::private_acl(&user.sid);
        for directory in [true, false] {
            let acl = inherited_acl(&root, directory, Some(&user.sid));
            let snapshot = |owner, acl| Snapshot {
                owner,
                group: None,
                control: super::super::descriptor::DACL_PRESENT,
                dacl: Dacl::Present(acl),
            };
            let check = |s| private_acl(s, &user, Some((&root, directory)));
            assert!(check(snapshot(Some(user.sid.clone()), acl.clone())).is_ok());
            assert!(check(snapshot(None, acl.clone())).is_err());
            let mut reversed = acl.clone();
            reversed.aces.reverse();
            assert!(check(snapshot(Some(user.sid.clone()), reversed)).is_ok());
            let mut extra = acl;
            extra.aces.push(root.aces[0].clone());
            assert!(check(snapshot(Some(user.sid.clone()), extra)).is_err());
        }
    }

    #[test]
    fn session_names_follow_the_host_grammar_before_appending_jsonl() {
        let id = "12345678-1234-1234-1234-123456789abc";
        for prefix in ["", "sub-a1-", "a2a-wire-9z-"] {
            assert!(valid_session_id(&format!("{prefix}{id}")));
        }
        for prefix in [
            "sub--",
            "sub-A-",
            "a2a-wire-z_-",
            "a2a-",
            r"..\",
            "x:",
            "a/",
            "sub-a-b-",
        ] {
            assert!(!valid_session_id(&format!("{prefix}{id}")));
        }
        for invalid in [
            id.to_uppercase(),
            format!("{id}.jsonl"),
            format!("{id}:x"),
            id.replace('-', "a"),
            format!("sub-{}-{id}", "z".repeat(220)),
        ] {
            assert!(!valid_session_id(&invalid));
        }
    }
}
