//! The session owns a fixed set of directories. Pin only the known generations
//! and layouts, never follow a link, and retire the journal after sidecars.
use super::*;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Kind {
    Checkpoints,
    Session,
    Diff,
    Held,
    ToolResults,
    ToolOutput,
    Truncated,
}

fn recovery(name: &str) -> &str {
    let name = name.strip_suffix(".pending").unwrap_or(name);
    name.strip_suffix(".2")
        .or_else(|| name.strip_suffix(".3"))
        .unwrap_or(name)
}

fn hex_key(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

fn identifier(value: &str) -> bool {
    value.len() == 36
        && value
            .bytes()
            .all(|c| c == b'-' || c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
}

impl Kind {
    fn file(self, name: &str) -> bool {
        match self {
            Self::Checkpoints => {
                name == "history-pending.json"
                    || name.strip_suffix(".jsonl").is_some_and(|number| {
                        number.parse::<u64>().is_ok_and(|n| {
                            (1..=9_007_199_254_740_991).contains(&n) && n.to_string() == number
                        })
                    })
            }
            Self::Session => matches!(
                recovery(name),
                "original.damaged-jsonl" | "record.damaged.bak"
            ),
            Self::Diff => name.strip_suffix(".json").is_some_and(|key| {
                (1..=128).contains(&key.len())
                    && key
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            }),
            Self::Held => {
                let base = recovery(name);
                base.strip_suffix(".damaged.bak")
                    .unwrap_or(base)
                    .strip_suffix(".json")
                    .is_some_and(identifier)
            }
            Self::ToolResults => {
                if let Some((key, hash)) = name
                    .strip_suffix(".pending")
                    .and_then(|base| base.split_once(".txt."))
                {
                    return hex_key(key, 32) && hex_key(hash, 64);
                }
                name.strip_suffix(".txt")
                    .or_else(|| name.strip_suffix(".json"))
                    .is_some_and(|key| hex_key(key, 32))
            }
            Self::ToolOutput => {
                let stem = if let Some(temp) = name.strip_prefix('.') {
                    temp.strip_suffix(".part")
                        .or_else(|| temp.strip_suffix(".json.tmp"))
                } else {
                    name.strip_suffix(".bin")
                        .or_else(|| name.strip_suffix(".json"))
                };
                stem.and_then(|base| base.split_once('-'))
                    .is_some_and(|(key, id)| hex_key(key, 64) && identifier(id))
            }
            Self::Truncated => name
                .strip_prefix("compact-")
                .and_then(|base| {
                    base.strip_suffix(".txt")
                        .or_else(|| base.strip_suffix(".json"))
                })
                .is_some_and(|base| {
                    base.len() > 37
                        && base.is_ascii()
                        && base.as_bytes()[base.len() - 37] == b'-'
                        && identifier(&base[base.len() - 36..])
                }),
        }
    }
}

pub(super) fn open(
    creation: &Creation,
    parent: &Handle,
    name: &[u16],
    dir: bool,
) -> Result<Option<Handle>> {
    creation.relative(
        &HomeOpen {
            access: READ_ONLY | DELETE | if dir { TRAVERSE } else { 0 },
            share: SHARE_READ,
            disposition: OPEN,
            directory: dir,
            no_reparse: true,
        },
        parent,
        name,
        dir,
        REFUSED,
    )
}

struct Leaf {
    handle: Handle,
    revision: String,
    journal: Option<SessionDataOwner>,
}

impl Leaf {
    fn verify(&self, user: &Identity, parent: &RawAcl) -> Result<()> {
        require(stamp(&self.handle)? == self.revision)?;
        if let Some(owner) = &self.journal {
            owner.verify(&self.handle, user, parent)
        } else {
            regular(&self.handle)?;
            private_acl(
                read_descriptor(&self.handle)?.1,
                user,
                Some((parent, false)),
            )?;
            Ok(())
        }
    }
}

pub(super) struct Folder {
    handle: Handle,
    revision: String,
    session: Option<SessionDataOwner>,
    files: Vec<Leaf>,
    subfolders: Vec<Folder>,
}

impl Folder {
    fn acl(&self, user: &Identity, parent: &RawAcl) -> Result<RawAcl> {
        require(stamp(&self.handle)? == self.revision)?;
        match &self.session {
            Some(owner) => owner.verify_directory(&self.handle, user, parent),
            None => private_acl(admission::read(&self.handle)?.1, user, Some((parent, true))),
        }
    }

    pub(super) fn pin(
        creation: &Creation,
        user: &Identity,
        parent: &RawAcl,
        handle: Handle,
        revision: String,
        kind: Kind,
        journal: &str,
    ) -> Result<Self> {
        let mut folder = Self {
            handle,
            revision,
            session: (kind == Kind::Session).then(SessionDataOwner::default),
            files: Vec::new(),
            subfolders: Vec::new(),
        };
        let acl = folder.acl(user, parent)?;
        let mut journal_seen = false;
        for raw in entries(&folder.handle)? {
            let name = String::from_utf16(&raw).map_err(|_| REFUSED)?;
            // This is the only level allowed to contain directories.
            let child = match (kind, name.as_str()) {
                (Kind::Session, "tool-results") => Some(Kind::ToolResults),
                (Kind::Session, "tool-output") => Some(Kind::ToolOutput),
                (Kind::Session, "truncated") => Some(Kind::Truncated),
                _ => None,
            };
            let inflight = kind == Kind::Session && name == "turn-inflight.json";
            require(child.is_some() || inflight || kind.file(&name))?;
            let held = open(creation, &folder.handle, &raw, child.is_some())?.ok_or(REFUSED)?;
            let version = stamp(&held)?;
            if let Some(child) = child {
                folder
                    .subfolders
                    .push(Self::pin(creation, user, &acl, held, version, child, "")?);
                continue;
            }
            if inflight {
                require(!journal_seen && version == journal)?;
                journal_seen = true;
            }
            let file = Leaf {
                handle: held,
                revision: version,
                journal: inflight.then(SessionDataOwner::default),
            };
            file.verify(user, &acl)?;
            folder.files.push(file);
        }
        require(journal_seen == !journal.is_empty())?;
        Ok(folder)
    }

    pub(super) fn verify(&self, user: &Identity, parent: &RawAcl) -> Result<()> {
        let acl = self.acl(user, parent)?;
        // All original leaves remain pinned. Refuse additions before retiring any file.
        require(entries(&self.handle)?.len() == self.files.len() + self.subfolders.len())?;
        for file in &self.files {
            file.verify(user, &acl)?;
        }
        for child in &self.subfolders {
            child.verify(user, &acl)?;
        }
        Ok(())
    }

    pub(super) fn discard_tree(mut self) -> Result<()> {
        for child in self.subfolders {
            child.discard_tree()?;
        }
        if let Some(i) = self.files.iter().position(|file| file.journal.is_some()) {
            let last = self.files.len() - 1;
            self.files.swap(i, last);
        }
        for file in self.files {
            require(discard_home_entry(&file.handle))?;
        }
        require(discard_home_entry(&self.handle))
    }
}
