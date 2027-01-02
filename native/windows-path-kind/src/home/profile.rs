//! The native owner serializes admission on the pinned instance file. This
//! byte is beyond SQLite's locking page. It closes the gap between probing
//! for old readers and taking the writer reservation, even across sessions.
use super::{
    admission, configuration, descriptor::Dacl, handles::*, identity::Identity, replace, root::Root,
};
use crate::windows::*;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LockFile(file: Raw, low: u32, high: u32, bytes: u32, high_bytes: u32) -> i32;
}

// NT FILE_OPEN_IF never truncates an existing mutex. Apply the authenticated
// account's owner and private DACL atomically to newly created objects.
const OPEN_IF: u32 = 3;

pub struct ProfilePin<'a> {
    chain: admission::BootPath<'a>,
    directory: Handle,
    file: Handle,
}

/// Read a checkpointed, closed search database without creating any SQLite
/// sidecars. The pin excludes writers and renames while SQLite uses its own
/// read-only handle. A surviving journal is for the existing recovery owner.
pub struct SearchIndexPin<'a> {
    chain: admission::BootPath<'a>,
    directory: Handle,
    file: Handle,
}

impl<'a> SearchIndexPin<'a> {
    pub fn acquire(path: &'a [u16]) -> Option<Self> {
        let root = hex(path.iter().flat_map(|unit| unit.to_le_bytes()));
        if !configuration::bound_home(&root, path) {
            return None;
        }
        let user = Identity::current().ok()?;
        let chain = admission::pin_existing(path, &user).ok()?;
        let directory = Self::existing(chain.home(), "search", true)??;
        let file = Self::existing(&directory, "index.db", false)??;
        let pin = Self {
            chain,
            directory,
            file,
        };
        pin.valid().then_some(pin)
    }

    fn existing(parent: &Handle, name: &str, directory: bool) -> Option<Option<Handle>> {
        let options = HomeOpen {
            access: READ_ONLY | if directory { TRAVERSE } else { 0 },
            share: if directory { PINNED_SHARE } else { SHARE_READ },
            disposition: OPEN,
            directory,
            no_reparse: true,
        };
        // OPEN never creates a file. These names are all fixed ASCII leaves.
        unsafe { options.relative(parent, &ascii(name), std::ptr::null(), false) }.ok()
    }

    fn verify(&self) -> Option<()> {
        self.chain.verify().ok()?;
        let user = Identity::current().ok()?;
        let root_acl =
            replace::private_acl(admission::read(self.chain.home()).ok()?.1, &user, None).ok()?;
        let directory_acl = replace::private_acl(
            admission::read(&self.directory).ok()?.1,
            &user,
            Some((&root_acl, true)),
        )
        .ok()?;
        replace::private_acl(
            read_descriptor(&self.file).ok()?.1,
            &user,
            Some((&directory_acl, false)),
        )
        .ok()?;
        let info = legacy(self.file.raw()).ok()?;
        if info.links != 1 || info.attributes & (DIRECTORY | REPARSE) != 0 {
            return None;
        }
        for name in ["index.db-wal", "index.db-shm", "index.db-journal"] {
            if Self::existing(&self.directory, name, false)?.is_some() {
                return None;
            }
        }
        Some(())
    }

    /// Bind a comparison to this exact file and change time, not just its name.
    pub fn generation(&self) -> Option<String> {
        replace::stamp(&self.file).ok()
    }

    pub fn valid(&self) -> bool {
        self.verify().is_some()
    }
}

impl<'a> ProfilePin<'a> {
    pub fn acquire(root: &str, path: &'a [u16]) -> Option<Self> {
        if !configuration::bound_home(root, path) {
            return None;
        }
        let user = Identity::current().ok()?;
        let chain = admission::pin_existing(path, &user).ok()?;
        // The lifetime lock precedes boot ACL repair. Only the same user-owned
        // legacy layout recognized by that repair may still inherit SYSTEM
        // and Administrators here. This exception is for the empty mutex only.
        let (_, snapshot) = admission::read(chain.home()).ok()?;
        let root_acl = match Root::classify(&snapshot, &user.sid) {
            Root::Legacy { .. } => match snapshot.dacl {
                Dacl::Present(acl) => acl,
                _ => return None,
            },
            _ => replace::private_acl(snapshot, &user, None).ok()?,
        };
        let creation = Creation::new(&user.sid).ok()?;
        let open = |parent, name: &str, directory| {
            creation
                .relative(
                    &HomeOpen {
                        access: READ_ONLY | if directory { TRAVERSE } else { 0 },
                        share: PINNED_SHARE,
                        disposition: OPEN_IF,
                        directory,
                        no_reparse: true,
                    },
                    parent,
                    &ascii(name),
                    true,
                    "Profile pin refused",
                )
                .ok()
                .flatten()
        };
        let directory = open(chain.home(), "host-runtime", true)?;
        let dir_acl = replace::private_acl(
            admission::read(&directory).ok()?.1,
            &user,
            Some((&root_acl, true)),
        )
        .ok()?;
        let file = open(&directory, "instance.sqlite", false)?;
        replace::private_acl(
            read_descriptor(&file).ok()?.1,
            &user,
            Some((&dir_acl, false)),
        )
        .ok()?;
        let pin = Self {
            chain,
            directory,
            file,
        };
        if !pin.valid() || unsafe { LockFile(pin.file.raw(), 0x7fff_ffff, 0, 1, 0) } == 0 {
            return None;
        }
        Some(pin)
    }

    pub fn valid(&self) -> bool {
        self.chain.verify().is_ok()
            && tag(self.directory.raw())
                .is_ok_and(|v| v.attributes & (DIRECTORY | REPARSE) == DIRECTORY)
            && legacy(self.file.raw())
                .is_ok_and(|v| v.links == 1 && v.attributes & (DIRECTORY | REPARSE) == 0)
            && size(self.file.raw()) == Ok(0)
    }
}
