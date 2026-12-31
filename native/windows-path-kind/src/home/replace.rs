//! A private request prepares one relative rename. The owner can revoke it
//! until it sends the grant. No document bytes or paths appear on argv.
use super::{
    admission,
    configuration::{borrowed_file, digest},
    handles::*,
    identity::Identity,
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

fn private(handle: &Handle, user: &Identity) -> Result<()> {
    let (_, descriptor) = admission::read(handle)?;
    match Root::classify(&descriptor, &user.sid) {
        Root::Strict => Ok(()),
        Root::Protected { foreign, .. } if foreign.is_empty() => Ok(()),
        _ => Err(REFUSED.into()),
    }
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

const MAX_PERMISSIONS_BYTES: usize = 1024 * 1024;

/// Only one grant can be spent, inside the same stack frame that holds the
/// verified handles. Never hand those handles to the transport.
#[allow(dead_code)] // The standalone helper obtains its grant from stdin.
pub fn replace_configuration(home_hex: &str, message: &str, grant: impl FnOnce() -> bool) -> u8 {
    replace(Some(home_hex), message, grant).unwrap_or(b'X')
}

enum Source<'a> {
    Staged { leaf: &'a str, id: &'a str },
    Permissions(&'a [u8]),
}

fn replace(home_hex: Option<&str>, message: &str, grant: impl FnOnce() -> bool) -> Result<u8> {
    let (
        home,
        sid,
        root_stamp,
        config_stamp,
        marker_stamp,
        name,
        target_stamp,
        length,
        hash,
        source,
    ) = if message.starts_with("permissions-v1\n") {
        // Only the private core has a launch-bound home. This variant
        // accepts neither a destination nor a caller-selected stage.
        let home = home_hex.ok_or(REFUSED)?;
        let fields: [&str; 7] = message
            .splitn(7, '\n')
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| REFUSED)?;
        let [_, sid, root, target, length, hash, body] = fields;
        require(
            (1..=MAX_PERMISSIONS_BYTES).contains(&body.len())
                && message.len() - body.len() <= 2048
                && length == body.len().to_string()
                && hash.len() == 44
                && !body.contains('\0')
                && body.trim().starts_with('{')
                && body.trim().ends_with('}'),
        )?;
        (
            home,
            sid,
            root,
            "",
            "",
            "permissions.json",
            target,
            length,
            hash,
            Source::Permissions(body.as_bytes()),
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
    require(!permissions || (config_stamp.is_empty() && marker_stamp.is_empty()))?;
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
                &ascii("config"),
                true,
                REFUSED,
            )?
            .ok_or(REFUSED)?;
        &protected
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
        if let Some(marker) = &marker {
            regular(marker)?;
            require(stamp(marker)? == marker_stamp)?;
        } else {
            private(root, &user)?;
        }
        if permissions {
            // A sibling log or workspace may change the root clock at any time.
            // Require the sealed object and freshly verify its DACL on each pass.
            require(admission::identity_key(admission::identity(root)?) == root_stamp)?;
        } else {
            private(directory, &user)?;
            require(stamp(root)? == root_stamp && stamp(directory)? == config_stamp)?;
        }
        match open_file(name, READ_ATTRIBUTES | SYNCHRONIZE, SHARE_ALL)? {
            None => require(target_stamp.is_empty()),
            Some(handle) => {
                regular(&handle)?;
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
        Source::Permissions(_) => {
            verify()?;
            let leaf = ascii(&format!(".permissions.json.{}.tmp", unique_suffix()?));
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
        if matches!(source, Source::Permissions(_)) {
            let (_, descriptor) = read_descriptor(&stage)?;
            require(matches!(
                Root::classify(&descriptor, &user.sid),
                Root::Strict
            ))?;
        }
        Ok(())
    };
    let commit = || -> Result<u8> {
        if let Source::Permissions(body) = source {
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
    if matches!(source, Source::Permissions(_)) && !matches!(result, Ok(b'C')) {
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
}
