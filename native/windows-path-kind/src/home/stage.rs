//! Operation-private staging kept open until a commit or abort.
use super::{
    configuration::borrowed_file, handles::*, recovery::unique_suffix, replace::regular, root::Root,
};
use crate::{
    directory::{discard_home_entry, hash_config_source},
    windows::*,
};

const REFUSED: &str = "Session stage refused";

fn require(ok: bool) -> Result<()> {
    ok.then_some(()).ok_or_else(|| REFUSED.into())
}

pub(super) fn digest(reader: &mut impl std::io::Read) -> Result<String> {
    hash_config_source(reader)
        .map(hex)
        .map_err(|_| REFUSED.into())
}

// Only names issued here can be recovered as interrupted native writes.
// The deletion plan separately restricts each kind to its original parent.
#[derive(Clone, Copy)]
pub(super) enum StageKind {
    Session,
    Journal,
    Archive,
    Permissions,
}

impl StageKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Session => "session",
            Self::Journal => super::journal::NAME,
            Self::Archive => "archive",
            Self::Permissions => "permissions.json",
        }
    }

    pub(super) fn create(
        self,
        creation: &Creation,
        dir: &Handle,
        write_through: bool,
    ) -> Result<Handle> {
        let leaf = ascii(&format!(".{}.{}.tmp", self.prefix(), unique_suffix()?));
        creation.private_stage(dir, &leaf, write_through, REFUSED)
    }

    pub(super) fn matches(self, name: &str) -> bool {
        let Some(id) = name
            .strip_prefix('.')
            .and_then(|s| s.strip_prefix(self.prefix()))
            .and_then(|s| s.strip_prefix('.'))
            .and_then(|s| s.strip_suffix(".tmp"))
        else {
            return false;
        };
        // unique_suffix() emits a lowercase compact UUIDv4, not arbitrary hex.
        id.len() == 32
            && id.as_bytes()[12] == b'4'
            && matches!(id.as_bytes()[16], b'8' | b'9' | b'a' | b'b')
            && id
                .bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    }
}

pub(super) fn verify_private(file: &Handle, sid: &[u8]) -> Result<()> {
    regular(file)?;
    require(matches!(
        Root::classify(&read_descriptor(file)?.1, sid),
        Root::Strict
    ))
}

pub(super) struct Stage {
    pub(super) handle: Handle,
    pub(super) remove: bool,
}

impl Drop for Stage {
    fn drop(&mut self) {
        if self.remove {
            discard_home_entry(&self.handle);
        }
    }
}

impl Stage {
    pub(super) fn prepare(
        creation: &Creation,
        dir: &Handle,
        body: &[u8],
        expected: &str,
    ) -> Result<Self> {
        let stage = Stage {
            handle: StageKind::Session.create(creation, dir, false)?,
            remove: true,
        };
        let raw = stage.handle.raw();
        write_all(raw, body).map_err(Error::system(REFUSED))?;
        flush(raw).map_err(Error::system(REFUSED))?;
        seek(raw, 0).map_err(Error::system(REFUSED))?;
        require(
            size(raw).map_err(Error::system(REFUSED))? == body.len() as i64
                && digest(&mut *borrowed_file(&stage.handle))? == expected,
        )?;
        Ok(stage)
    }

    pub(super) fn verify(&self, sid: &[u8]) -> Result<()> {
        verify_private(&self.handle, sid)
    }
}
