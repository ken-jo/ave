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
        let leaf = ascii(&format!(".session.{}.tmp", unique_suffix()?));
        let stage = Stage {
            handle: creation.private_stage(dir, &leaf, false, REFUSED)?,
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
        regular(&self.handle)?;
        require(matches!(
            Root::classify(&read_descriptor(&self.handle)?.1, sid),
            Root::Strict
        ))
    }
}
