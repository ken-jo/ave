//! Turn recovery is retired only under the verified session tree, after
//! the core has matched both files without releasing either handle.
use super::{
    admission,
    configuration::borrowed_file,
    descriptor::RawAcl,
    handles::*,
    identity::Identity,
    replace::{
        SessionDataOwner, home_and_user, open_directory, stamp, valid_session_id, verify_sessions,
    },
};
use crate::{
    directory::{discard_home_entry, rename_home_entry},
    windows::*,
};
use std::io::Read;

pub(super) const NAME: &str = "turn-inflight.json";
// Only the last journal a new turn met is kept. Nothing folds it back.
pub(super) const PREVIOUS: &str = "turn-inflight.previous.json";
const REFUSED: &str = "Session journal refused";
pub(super) const MAX_BYTES: i64 = 32 * 1024 * 1024;

pub(super) struct Folder {
    pub handle: Handle,
    identity: String,
    owner: SessionDataOwner,
}

impl Folder {
    pub fn pin(creation: &Creation, sessions: &Handle, id: &str, expected: &str) -> Result<Self> {
        if !valid_session_id(id) {
            return Err(REFUSED.into());
        }
        // Missing at preparation means CREATE only. Do not adopt a folder
        // another owner placed here while this request was in flight.
        let handle = open_directory(creation, sessions, id, expected.is_empty())?;
        let identity = admission::identity_key(admission::identity(&handle)?);
        if !expected.is_empty() && identity != expected {
            return Err(REFUSED.into());
        }
        Ok(Self {
            handle,
            identity,
            owner: SessionDataOwner::default(),
        })
    }

    pub fn verify(&self, sessions_acl: &RawAcl, user: &Identity) -> Result<RawAcl> {
        if admission::identity_key(admission::identity(&self.handle)?) != self.identity {
            return Err(REFUSED.into());
        }
        self.owner
            .verify_directory(&self.handle, user, sessions_acl)
    }
}

fn read_journal(file: &Handle) -> Result<Vec<u8>> {
    let length = size(file.raw()).map_err(Error::system(REFUSED))?;
    if !(1..=MAX_BYTES).contains(&length) {
        return Err(REFUSED.into());
    }
    let mut bytes = vec![0; length as usize];
    read_exact(file.raw(), &mut bytes).map_err(Error::system(REFUSED))?;
    Ok(bytes)
}

#[allow(dead_code)] // The standalone helper has no authority to retire a journal.
pub fn settle_journal(
    home_hex: &str,
    message: &str,
    decide: impl FnOnce(&[u8], &mut dyn Read) -> bool,
) -> bool {
    settle(home_hex, message, decide).is_ok()
}

fn settle(
    home_hex: &str,
    message: &str,
    decide: impl FnOnce(&[u8], &mut dyn Read) -> bool,
) -> Result<()> {
    if message.len() > 2048 || !message.is_ascii() {
        return Err(REFUSED.into());
    }
    let parts: [&str; 8] = message
        .splitn(8, '\n')
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| REFUSED)?;
    let [
        kind,
        sid,
        root_id,
        sessions_id,
        id,
        folder_id,
        journal_id,
        transcript_id,
    ] = parts;
    // Only an ordinary save has to show that it holds the turn. The host names
    // the exact journal its saved history was folded from, or a new turn meets.
    let (compare, aside) = match kind {
        "journal-retire-v1" => (true, false),
        "journal-folded-v1" => (false, false),
        "journal-aside-v1" => (false, true),
        _ => return Err(REFUSED.into()),
    };
    if folder_id.is_empty()
        || journal_id.is_empty()
        || transcript_id.is_empty()
        || transcript_id.contains('\n')
    {
        return Err(REFUSED.into());
    }
    let (path, user) = home_and_user(Some(home_hex), home_hex, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let folder = Folder::pin(&creation, &sessions, id, folder_id)?;
    let open = |parent: &Handle, name: &str, access| {
        creation
            .relative(
                &HomeOpen {
                    access,
                    share: SHARE_READ,
                    disposition: OPEN,
                    directory: false,
                    no_reparse: true,
                },
                parent,
                &ascii(name),
                false,
                REFUSED,
            )?
            .ok_or_else(|| Error::from(REFUSED))
    };
    let journal = open(&folder.handle, NAME, READ_ONLY | DELETE)?;
    let transcript = open(&sessions, &format!("{id}.jsonl"), READ_ONLY)?;
    let transcript_owner = SessionDataOwner::default();
    let journal_owner = SessionDataOwner::default();
    let verify = || -> Result<()> {
        chain.verify()?;
        let acl = verify_sessions(root, root_id, &sessions, sessions_id, &user)?;
        let inner = folder.verify(&acl, &user)?;
        journal_owner.verify(&journal, &user, &inner)?;
        transcript_owner.verify(&transcript, &user, &acl)?;
        if stamp(&journal)? != journal_id || stamp(&transcript)? != transcript_id {
            return Err(REFUSED.into());
        }
        Ok(())
    };
    verify()?;
    if compare {
        // Only the journal is a bounded object. Never allocate a copy of the
        // transcript or retire on a prefix, even for an owned large session.
        let length = size(transcript.raw()).map_err(Error::system(REFUSED))?;
        if length <= 0 {
            return Err(REFUSED.into());
        }
        let mut input = borrowed_file(&transcript);
        let mut reader = (&mut *input).take(length as u64);
        if !decide(&read_journal(&journal)?, &mut reader)
            || reader.limit() != 0
            || size(transcript.raw()).map_err(Error::system(REFUSED))? != length
        {
            return Err(REFUSED.into());
        }
        verify()?;
    }
    let settled = if aside {
        rename_home_entry(&journal, &folder.handle, &ascii(PREVIOUS), true).is_ok()
    } else {
        discard_home_entry(&journal)
    };
    settled.then_some(()).ok_or_else(|| REFUSED.into())
}
