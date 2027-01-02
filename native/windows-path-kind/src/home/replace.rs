//! A private request prepares one relative rename. The owner can revoke it
//! until it sends the grant. No document bytes or paths appear on argv.
use super::{
    admission,
    configuration::{borrowed_file, digest},
    descriptor::{DACL_PROTECTED, Dacl, RawAcl, Snapshot},
    handles::*,
    identity::Identity,
    inheritance::inherited_acl,
    journal,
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

// An elevated host can leave its default group as the owner. Only use this
// for the fixed transcript, metadata, session directory and turn journal
// beneath a verified sessions directory. Keep a separate proof per object.
// Control files and the sessions directory itself always use private_acl.
#[derive(Default)]
pub(super) struct SessionDataOwner(std::cell::OnceCell<bool>);

impl SessionDataOwner {
    pub(super) fn verify(&self, file: &Handle, user: &Identity, parent: &RawAcl) -> Result<()> {
        regular(file)?;
        self.check(read_descriptor(file)?.1, user, parent, false)
            .map(|_| ())
    }

    pub(super) fn verify_directory(
        &self,
        dir: &Handle,
        user: &Identity,
        parent: &RawAcl,
    ) -> Result<RawAcl> {
        self.check(admission::read(dir)?.1, user, parent, true)
    }

    pub(super) fn requires_private_copy(&self) -> bool {
        self.0.get() != Some(&false)
    }

    fn check(
        &self,
        descriptor: Snapshot,
        user: &Identity,
        parent: &RawAcl,
        directory: bool,
    ) -> Result<RawAcl> {
        let elevated = descriptor.owner.as_deref() == Some(super::root::ADMINISTRATORS);
        let verified = if elevated {
            require(descriptor.control & DACL_PROTECTED == 0)?;
            let Dacl::Present(actual) = descriptor.dacl else {
                return Err(REFUSED.into());
            };
            let expected = inherited_acl(parent, directory, Some(super::root::ADMINISTRATORS));
            require(actual == expected)?;
            let mut grants = inherited_acl(
                &super::root::private_acl(&user.sid),
                directory,
                Some(&user.sid),
            );
            if actual != grants {
                grants.aces.swap(0, 1);
            }
            require(actual == grants)?;
            actual
        } else {
            private_acl(descriptor, user, Some((parent, directory)))?
        };
        // A change of owner during the grant invalidates the operation
        // even if both owners individually meet the rule.
        require(*self.0.get_or_init(|| elevated) == elevated)?;
        Ok(verified)
    }
}

pub(super) fn private(handle: &Handle, user: &Identity) -> Result<RawAcl> {
    private_acl(admission::read(handle)?.1, user, None)
}

pub(super) fn stamp(file: &Handle) -> Result<String> {
    let id = admission::identity_key(admission::identity(file)?);
    let clock = basic(file.raw()).map_err(Error::system(REFUSED))?.change;
    require(clock > 0)?;
    Ok(format!("{id}:0x{clock:016x}"))
}

pub(super) fn regular(file: &Handle) -> Result<Legacy> {
    let facts = legacy(file.raw()).map_err(Error::system(REFUSED))?;
    require(facts.attributes & (DIRECTORY | REPARSE) == 0 && facts.links == 1)?;
    Ok(facts)
}

pub(super) fn open_directory(
    creation: &Creation,
    parent: &Handle,
    leaf: &str,
    create: bool,
) -> Result<Handle> {
    creation
        .relative(
            &HomeOpen {
                access: READ_ONLY | TRAVERSE,
                share: PINNED_SHARE,
                disposition: if create { CREATE } else { OPEN },
                directory: true,
                no_reparse: true,
            },
            parent,
            &ascii(leaf),
            true,
            REFUSED,
        )?
        .ok_or_else(|| REFUSED.into())
}

pub(super) fn home_and_user(
    home_hex: Option<&str>,
    home: &str,
    sid: &str,
) -> Result<(Vec<u16>, Identity)> {
    require(!home.is_empty() && home.len().is_multiple_of(4) && home.len() / 4 <= 32767)?;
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
    Ok((path, user))
}

pub(super) fn verify_sessions(
    root: &Handle,
    root_stamp: &str,
    sessions: &Handle,
    sessions_stamp: &str,
    user: &Identity,
) -> Result<RawAcl> {
    // Sibling logs, workspaces and other sessions can change directory
    // clocks at any time. Bind to both objects and freshly verify their ACLs.
    require(admission::identity_key(admission::identity(root)?) == root_stamp)?;
    require(admission::identity_key(admission::identity(sessions)?) == sessions_stamp)?;
    let root_acl = private(root, user)?;
    private_acl(admission::read(sessions)?.1, user, Some((&root_acl, true)))
}

fn checkpoint_name(number: &str) -> Result<String> {
    require(
        number
            .parse::<u64>()
            .is_ok_and(|n| (1..=9_007_199_254_740_991).contains(&n) && n.to_string() == number),
    )?;
    Ok(format!("{number}.jsonl"))
}

fn checkpoint_folders(
    creation: &Creation,
    sessions: &Handle,
    id: &str,
) -> Result<(Handle, Handle)> {
    require(valid_session_id(id))?;
    let root = open_directory(creation, sessions, ".checkpoints", false)?;
    let folder = open_directory(creation, &root, id, false)?;
    Ok((root, folder))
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
        let leaf = ascii(&checkpoint_name(number)?);
        let (root, folder) = checkpoint_folders(creation, sessions, id)?;
        Ok(Self { root, folder, leaf })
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
pub(crate) fn valid_session_id(id: &str) -> bool {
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
    replace(Some(home_hex), message, None, grant).unwrap_or(b'X')
}

/// Only the core may supply an authenticated, ordered stream. An empty
/// chunk means abort, including after the exact declared byte count.
#[allow(dead_code)] // No stream entry point in the standalone helper.
pub fn replace_session_stream(
    home_hex: &str,
    header: &str,
    mut chunks: impl Iterator<Item = Vec<u8>>,
    grant: impl FnOnce() -> bool,
) -> u8 {
    replace(Some(home_hex), header, Some(&mut chunks), grant).unwrap_or(b'X')
}

fn write_stream(
    stage: &Handle,
    mut remaining: u64,
    chunks: &mut dyn Iterator<Item = Vec<u8>>,
    object: bool,
) -> Result<()> {
    let mut object_end = None;
    for chunk in chunks {
        require((1..=MAX_BODY_BYTES).contains(&chunk.len()) && !chunk.contains(&0))?;
        remaining = remaining.checked_sub(chunk.len() as u64).ok_or(REFUSED)?;
        if object {
            // The authenticated producer validates the JSON record. Check
            // its object envelope here even when chunks split UTF-8 scalars.
            let part = chunk.trim_ascii();
            if !part.is_empty() {
                require(object_end.is_some() || part[0] == b'{')?;
                object_end = part.last().copied();
            }
        } else {
            require(remaining != 0 || chunk.last() == Some(&b'\n'))?;
        }
        write_all(stage.raw(), &chunk).map_err(Error::system(REFUSED))?;
    }
    require(remaining == 0 && (!object || object_end == Some(b'}')))
}

enum Source<'a> {
    Staged { leaf: &'a str, id: &'a str },
    Owned(&'a [u8]),
    Stream(u64),
    RecoveryCopy(&'a str),
}

// A touch never opens an existing transcript for data writes. The owner
// pins the exact entry through the grant, or creates a new, empty file
// exclusively after approval. There is no replace-on-collision fallback.
fn touch(home: &str, message: &str, grant: impl FnOnce() -> bool) -> Result<u8> {
    const WRITE_ATTRIBUTES: u32 = 0x100;
    require(message.len() <= 2048)?;
    let fields: [&str; 7] = message
        .split('\n')
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| REFUSED)?;
    let [_, sid, root_stamp, sessions_stamp, id, expected, operation] = fields;
    require(valid_session_id(id) && matches!(operation, "bump" | "ensure"))?;
    let (path, user) = home_and_user(Some(home), home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let sessions = open_directory(&creation, root, "sessions", false)?;
    let verify = || {
        chain.verify()?;
        verify_sessions(root, root_stamp, &sessions, sessions_stamp, &user)
    };
    let leaf = ascii(&format!("{id}.jsonl"));
    let open = |disposition, access| {
        creation.relative(
            &HomeOpen {
                // READ_DATA participates in share checks. Attribute-only access
                // would let another process rename the document mid-grant.
                access: READ_ONLY | access,
                share: SHARE_READ,
                disposition,
                directory: false,
                no_reparse: true,
            },
            &sessions,
            &leaf,
            true,
            REFUSED,
        )
    };
    let parent = verify()?;
    let bump = operation == "bump";
    let target = open(OPEN, if bump { WRITE_ATTRIBUTES } else { 0 })?;
    if let Some(target) = target {
        let owner = SessionDataOwner::default();
        let check = |acl: &RawAcl| -> Result<()> {
            owner.verify(&target, &user, acl)?;
            require(stamp(&target)? == expected)
        };
        check(&parent)?;
        require(grant())?;
        check(&verify()?)?;
        if bump {
            let now = std::time::SystemTime::now();
            let times = std::fs::FileTimes::new()
                .set_accessed(now)
                .set_modified(now);
            borrowed_file(&target)
                .set_times(times)
                .map_err(|_| REFUSED)?;
        }
    } else {
        require(expected.is_empty() && grant())?;
        verify()?;
        let target = open(CREATE, WRITE_DATA)?.ok_or(REFUSED)?;
        regular(&target)?;
        private_acl(read_descriptor(&target)?.1, &user, None)?;
        flush(target.raw()).map_err(Error::system(REFUSED))?;
    }
    Ok(b'C')
}

fn replace(
    home_hex: Option<&str>,
    message: &str,
    chunks: Option<&mut dyn Iterator<Item = Vec<u8>>>,
    grant: impl FnOnce() -> bool,
) -> Result<u8> {
    if message.starts_with("checkpoint-publish-v1\n") {
        require(chunks.is_none())?;
        return super::archive_publish::publish(home_hex.ok_or(REFUSED)?, message, grant);
    }
    if message.starts_with("session-marker-v1\n") {
        require(chunks.is_none())?;
        return super::session_delete::update_marker(home_hex.ok_or(REFUSED)?, message, grant);
    }
    if message.starts_with("session-delete-v1\n") || message.starts_with("session-delete-v2\n") {
        require(chunks.is_none())?;
        return super::session_delete::retire_session(home_hex.ok_or(REFUSED)?, message, grant);
    }
    if message.starts_with("checkpoint-retire-v1\n") {
        require(chunks.is_none())?;
        return super::checkpoint_retirement::retire(home_hex.ok_or(REFUSED)?, message, grant);
    }
    if message.starts_with("touch-v1\n") {
        require(chunks.is_none())?;
        return touch(home_hex.ok_or(REFUSED)?, message, grant);
    }
    let repair = message.starts_with("search-repair-v1\n");
    let copy_active = message.starts_with("active-copy-v1\n");
    let copy_metadata = message.starts_with("metadata-copy-v1\n");
    let copy_record = copy_metadata || message.starts_with("session-copy-v1\n");
    let recovery = copy_record || copy_active;
    let fixed = repair || recovery || message.starts_with("active-v1\n");
    let mut source_name = String::new();
    let streamed_journal = message.starts_with("journal-stream-v1\n");
    let streamed_metadata = message.starts_with("metadata-stream-v1\n");
    let streamed_transcript = message.starts_with("session-stream-v1\n");
    let streamed_snapshot = message.starts_with("snapshot-stream-v1\n");
    let stream = streamed_journal || streamed_metadata || streamed_transcript || streamed_snapshot;
    require(stream == chunks.is_some())?;
    let journal = streamed_journal || message.starts_with("journal-v1\n");
    let metadata = streamed_metadata || message.starts_with("metadata-v1\n");
    let transcript = streamed_transcript || message.starts_with("session-v1\n");
    let snapshot = streamed_snapshot || message.starts_with("snapshot-v1\n");
    let session = transcript || metadata || journal || fixed || snapshot;
    let mut snapshot_proof = None;
    let mut folder_proof = None;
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
        let count = if snapshot {
            12
        } else if copy_record {
            11
        } else if journal {
            10
        } else if fixed && !copy_active {
            8
        } else if session {
            9
        } else {
            7
        };
        let mut fields = message.splitn(count, '\n').skip(1);
        let mut next = || fields.next().ok_or(REFUSED);
        let (sid, root) = (next()?, next()?);
        let (directory, name) = if repair {
            (next()?, ".search-repair.json")
        } else if recovery {
            let directory = next()?;
            let base = if copy_record {
                let id = next()?;
                require(valid_session_id(id))?;
                let folder = next()?;
                require(!folder.is_empty())?;
                folder_proof = Some((id, folder));
                let (extension, backup) = if copy_metadata {
                    (".meta.json", "record.damaged.bak")
                } else {
                    (".jsonl", "original.damaged-jsonl")
                };
                require(id.len() + extension.len() <= 255)?;
                source_name = format!("{id}{extension}");
                backup
            } else {
                source_name = ".active-session.json".to_owned();
                ".active-session.json.damaged.bak"
            };
            let suffix = match next()? {
                "1" => "",
                "2" => ".2",
                "3" => ".3",
                _ => return Err(REFUSED.into()),
            };
            session_name = format!("{base}{suffix}");
            (directory, session_name.as_str())
        } else if fixed {
            (next()?, ".active-session.json")
        } else if session {
            let (sessions, id) = (next()?, next()?);
            require(valid_session_id(id))?;
            if snapshot {
                snapshot_proof = Some((id, next()?, next()?));
                session_name = checkpoint_name(next()?)?;
                (sessions, session_name.as_str())
            } else if journal {
                folder_proof = Some((id, next()?));
                (sessions, journal::NAME)
            } else {
                let suffix = if metadata { ".meta.json" } else { ".jsonl" };
                require(id.len() + suffix.len() <= 255)?;
                session_name = format!("{id}{suffix}");
                (sessions, session_name.as_str())
            }
        } else {
            ("", "permissions.json")
        };
        let original = if recovery { Some(next()?) } else { None };
        let (target, length, hash) = (next()?, next()?, next()?);
        let source = if let Some(expected) = original {
            require(!expected.is_empty() && message.len() <= 2048 && hash.len() == 44)?;
            Source::RecoveryCopy(expected)
        } else if stream {
            require(message.len() <= 2048 && hash.len() == 44 && fields.next().is_none())?;
            let bytes = length.parse::<u64>().map_err(|_| REFUSED)?;
            require(
                bytes > MAX_BODY_BYTES as u64
                    && bytes <= 9_007_199_254_740_991
                    && (transcript || snapshot || bytes <= journal::MAX_BYTES as u64)
                    && bytes.to_string() == length,
            )?;
            Source::Stream(bytes)
        } else {
            let body = next()?;
            validate_body(message, body, length, hash)?;
            require(if repair {
                // A complete rebuild also covers legacy markers naming individual rows.
                body == "true\n"
            } else if transcript || snapshot {
                body.ends_with('\n')
            } else {
                body.trim().starts_with('{') && body.trim().ends_with('}')
            })?;
            Source::Owned(body.as_bytes())
        };
        (
            home, sid, root, directory, "", name, target, length, hash, source,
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
    let (path, user) = home_and_user(home_hex, home, sid)?;
    let chain = admission::pin_existing(&path, &user)?;
    let root = chain.home();
    let creation = Creation::new(&user.sid)?;
    let protected;
    let boundary = if permissions {
        root
    } else {
        protected = open_directory(
            &creation,
            root,
            if session { "sessions" } else { "config" },
            false,
        )?;
        &protected
    };
    let session_folder = if let Some((id, expected)) = folder_proof {
        require(!target_stamp.contains('@') && (!expected.is_empty() || target_stamp.is_empty()))?;
        chain.verify()?;
        verify_sessions(root, root_stamp, boundary, directory_stamp, &user)?;
        Some(journal::Folder::pin(&creation, boundary, id, expected)?)
    } else {
        None
    };
    let checkpoint = if let Some((id, outer, inner)) = snapshot_proof {
        let (checkpoints, folder) = checkpoint_folders(&creation, boundary, id)?;
        Some((checkpoints, outer, folder, inner))
    } else {
        None
    };
    let directory = if let Some((_, _, folder, _)) = &checkpoint {
        folder
    } else {
        session_folder
            .as_ref()
            .map_or(boundary, |folder| &folder.handle)
    };
    let (target_stamp, archive) = match target_stamp.split_once('@') {
        Some((stamp, number)) if transcript && !stamp.is_empty() => (
            stamp,
            Some(ArchivePair::pin(directory, name, number, &creation)?),
        ),
        Some(_) => return Err(REFUSED.into()),
        None => (target_stamp, None),
    };
    let open_file = |parent: &Handle, leaf: &str, access, share| {
        creation.relative(
            &HomeOpen {
                access,
                share,
                disposition: OPEN,
                directory: false,
                no_reparse: true,
            },
            parent,
            &ascii(leaf),
            false,
            REFUSED,
        )
    };
    let marker = if marker_stamp.is_empty() {
        None
    } else {
        let handle =
            open_file(directory, ".ave-config-migrated", READ_ONLY, SHARE_READ)?.ok_or(REFUSED)?;
        regular(&handle)?;
        require(marker_matches(&handle)? && stamp(&handle)? == marker_stamp)?;
        Some(handle)
    };
    // The source always belongs directly to sessions. Its backup may live
    // in the corresponding child folder, with a different parent ACL.
    // Exclude writers and replacement until publication, including during grant.
    let original = match source {
        Source::RecoveryCopy(expected) => {
            let file = open_file(boundary, &source_name, READ_ONLY, SHARE_READ)?.ok_or(REFUSED)?;
            require(
                size(file.raw())
                    .map_err(Error::system(REFUSED))?
                    .to_string()
                    == length,
            )?;
            Some((file, expected))
        }
        _ => None,
    };
    let data_owner = SessionDataOwner::default();
    let verify = || -> Result<()> {
        chain.verify()?;
        let session_acl = if session {
            let acl = verify_sessions(root, root_stamp, boundary, directory_stamp, &user)?;
            if let Some((file, expected)) = &original {
                require(stamp(file)? == *expected)?;
                if copy_record {
                    data_owner.verify(file, &user, &acl)?;
                } else {
                    regular(file)?;
                    private_acl(read_descriptor(file)?.1, &user, Some((&acl, false)))?;
                }
            }
            Some(
                if let Some((checkpoints, outer, folder, inner)) = &checkpoint {
                    super::checkpoint_retirement::verify_directories(
                        &user,
                        &acl,
                        (checkpoints, outer),
                        (folder, inner),
                    )?
                    .1
                } else if let Some(folder) = &session_folder {
                    folder.verify(&acl, &user)?
                } else {
                    acl
                },
            )
        } else {
            if let Some(marker) = &marker {
                regular(marker)?;
                require(stamp(marker)? == marker_stamp)?;
            } else {
                private(root, &user)?;
            }
            if permissions {
                require(admission::identity_key(admission::identity(root)?) == root_stamp)?;
            } else {
                private(directory, &user)?;
                require(stamp(root)? == root_stamp && stamp(directory)? == directory_stamp)?;
            }
            None
        };
        let access = READ_ATTRIBUTES | SYNCHRONIZE | if session { READ_CONTROL } else { 0 };
        match open_file(directory, name, access, SHARE_ALL)? {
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
                } else if snapshot {
                    // Ordinary pre-compact writes never consume a transfer link or
                    // replace a large history archive (session-history-page.ts).
                    let facts = regular(&handle)?;
                    require(facts.size_high == 0 && facts.size_low < 128 * 1024 * 1024)?;
                } else if session && !fixed {
                    // Only a transcript, its metadata or its turn journal can reach this arm.
                    data_owner.verify(&handle, &user, session_acl.as_ref().ok_or(REFUSED)?)?;
                    return require(stamp(&handle)? == target_stamp);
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
            let stage =
                open_file(directory, leaf, READ_ONLY | DELETE, SHARE_READ)?.ok_or(REFUSED)?;
            let facts = regular(&stage)?;
            let created = basic(stage.raw()).map_err(Error::system(REFUSED))?.creation;
            let birth = (i128::from(created) - 116444736000000000) * 100;
            require(format!("{}:{}:{birth}", facts.volume, facts.index()) == id)?;
            stage
        }
        Source::Owned(_) | Source::Stream(_) | Source::RecoveryCopy(_) => {
            verify()?;
            let prefix = if journal {
                journal::NAME
            } else if session {
                "session"
            } else {
                "permissions.json"
            };
            let leaf = ascii(&format!(".{prefix}.{}.tmp", unique_suffix()?));
            // Overlap disk writes with delivery of subsequent chunks. The
            // final flush and full same-handle readback remain mandatory.
            // Short uploads finish before overlap pays for synchronous I/O.
            let write_through = matches!(source, Source::Stream(size) if size >= 8 * 1024 * 1024);
            creation.private_stage(directory, &leaf, write_through, REFUSED)?
        }
    };
    // Every error from this point, including a refused grant, must pass
    // through the same handle-only cleanup. A caller-owned stage stays its own.
    let owned = !matches!(source, Source::Staged { .. });
    let check_stage = || -> Result<()> {
        regular(&stage)?;
        if owned {
            let (_, descriptor) = read_descriptor(&stage)?;
            require(matches!(
                Root::classify(&descriptor, &user.sid),
                Root::Strict
            ))?;
        }
        Ok(())
    };
    let commit = || -> Result<u8> {
        if owned {
            check_stage()?;
            match source {
                Source::Owned(body) => {
                    write_all(stage.raw(), body).map_err(Error::system(REFUSED))?
                }
                Source::Stream(length) => {
                    write_stream(&stage, length, chunks.ok_or(REFUSED)?, journal || metadata)?
                }
                Source::RecoveryCopy(_) => {
                    let (file, _) = original.as_ref().ok_or(REFUSED)?;
                    std::io::copy(&mut *borrowed_file(file), &mut *borrowed_file(&stage))
                        .map_err(|_| REFUSED)?;
                }
                Source::Staged { .. } => return Err(REFUSED.into()),
            }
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
    if owned && !matches!(result, Ok(b'C')) {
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
        let result = replace(None, message, None, || {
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
        assert!(replace(None, message, None, || panic!("unbound request")).is_err());
    }

    #[test]
    fn standalone_helper_never_accepts_session_metadata() {
        let proof = "S-1\nr\nd\n12345678-1234-1234-1234-123456789abc\n";
        let hash = "RBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=";
        let direct = format!("metadata-v1\n{proof}\n2\n{hash}\n{{}}");
        let header = format!("metadata-stream-v1\n{proof}\n1048577\n{hash}");
        let denied = || panic!("unbound metadata");
        assert!(replace(None, &direct, None, denied).is_err());
        assert!(replace(None, &header, Some(&mut std::iter::empty()), denied).is_err());
    }

    #[test]
    fn snapshots_are_private_to_the_core_and_use_canonical_numbers() {
        assert_eq!(
            checkpoint_name("9007199254740991").unwrap(),
            "9007199254740991.jsonl"
        );
        for number in ["0", "+1", "01", "../1", "9007199254740992"] {
            assert!(checkpoint_name(number).is_err());
        }
        let proof = "S-1\nr\nd\n12345678-1234-1234-1234-123456789abc\nouter\ninner\n1\n";
        let hash = "AbpHGcgLb+kRsJGnwFEktk7uzpZOCcBY74+YBdrKVGs=";
        let direct = format!("snapshot-v1\n{proof}\n1\n{hash}\n\n");
        let header = format!("snapshot-stream-v1\n{proof}\n1048577\n{hash}");
        let denied = || panic!("unbound snapshot");
        assert!(replace(None, &direct, None, denied).is_err());
        assert!(replace(None, &header, Some(&mut std::iter::empty()), denied).is_err());
    }

    #[test]
    fn only_the_core_accepts_session_bodies() {
        let message = "session-v1\nS-1\nr\nd\n12345678-1234-1234-1234-123456789abc\n\n1\nAb\n\n";
        assert!(replace(None, message, None, || panic!("unbound session")).is_err());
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
    fn elevated_transcript_only_accepts_exact_inheritance_and_the_same_owner() {
        use super::super::{
            descriptor::DACL_PRESENT,
            root::{ADMINISTRATORS, SYSTEM},
        };
        let user = Identity::current().unwrap();
        let root = super::super::root::private_acl(&user.sid);
        let parent = inherited_acl(&root, true, Some(&user.sid));
        let expected = inherited_acl(&parent, false, Some(ADMINISTRATORS));
        let snapshot = |owner: Option<&[u8]>, dacl| Snapshot {
            owner: owner.map(Vec::from),
            group: None,
            control: DACL_PRESENT,
            dacl,
        };
        let admin = || snapshot(Some(ADMINISTRATORS), Dacl::Present(expected.clone()));
        let user_file = || snapshot(Some(&user.sid), Dacl::Present(expected.clone()));
        assert!(private_acl(admin(), &user, Some((&parent, false))).is_err());
        let proof = SessionDataOwner::default();
        let accepts = |value| proof.check(value, &user, &parent, false).is_ok();
        assert!(accepts(admin()) && accepts(admin()));
        assert!(proof.requires_private_copy());
        assert!(!accepts(user_file()));
        let other = SessionDataOwner::default();
        other.check(user_file(), &user, &parent, false).unwrap();
        assert!(!other.requires_private_copy());
        assert!(other.check(admin(), &user, &parent, false).is_err());
        for owner in [None, Some(SYSTEM), Some(&[42u8][..])] {
            assert!(!accepts(snapshot(owner, Dacl::Present(expected.clone()))));
        }
        for dacl in [
            Dacl::Absent,
            Dacl::Null,
            Dacl::Present(root.clone()),
            Dacl::Present(parent.clone()),
        ] {
            assert!(!accepts(snapshot(Some(ADMINISTRATORS), dacl)));
        }
        let mut protected = admin();
        protected.control |= DACL_PROTECTED;
        assert!(!accepts(protected));
        let inherited = |acl: &RawAcl| {
            snapshot(
                Some(ADMINISTRATORS),
                Dacl::Present(inherited_acl(acl, false, Some(ADMINISTRATORS))),
            )
        };
        let mut reversed = parent.clone();
        reversed.aces.reverse();
        assert!(proof.check(admin(), &user, &reversed, false).is_err());
        proof
            .check(inherited(&reversed), &user, &reversed, false)
            .unwrap();
        let mut extra = parent.clone();
        extra.aces.push(
            super::super::root::private_acl(ADMINISTRATORS)
                .aces
                .into_iter()
                .next()
                .unwrap(),
        );
        let mut partial = parent.clone();
        partial.aces[0].0[4] ^= 1;
        let mut missing = parent.clone();
        missing.aces.pop();
        let folder = |acl: &RawAcl| {
            snapshot(
                Some(ADMINISTRATORS),
                Dacl::Present(inherited_acl(acl, true, Some(ADMINISTRATORS))),
            )
        };
        let owner = SessionDataOwner::default();
        let inner = owner.check(folder(&parent), &user, &parent, true).unwrap();
        assert!(private_acl(folder(&parent), &user, Some((&parent, true))).is_err());
        assert!(owner.check(admin(), &user, &parent, true).is_err());
        assert!(owner.check(folder(&parent), &user, &parent, false).is_err());
        assert!(owner.check(inherited(&inner), &user, &inner, false).is_ok());
        let mut changed = folder(&parent);
        changed.owner = Some(user.sid.clone());
        assert!(owner.check(changed, &user, &parent, true).is_err());
        let mut protected_folder = folder(&parent);
        protected_folder.control |= DACL_PROTECTED;
        assert!(owner.check(protected_folder, &user, &parent, true).is_err());
        for bad in [missing, extra, partial] {
            assert!(owner.check(folder(&bad), &user, &bad, true).is_err());
            assert!(proof.check(inherited(&bad), &user, &bad, false).is_err());
        }
    }

    #[test]
    #[ignore = "requires AVE_TEST_TMP_ROOT and uses a simulated owner"]
    fn simulated_owner_with_real_file_inheritance() {
        use std::os::windows::ffi::OsStrExt;
        let scratch = std::env::var_os("AVE_TEST_TMP_ROOT").expect("requires AVE_TEST_TMP_ROOT");
        let parent = open_absolute(
            &scratch.encode_wide().collect::<Vec<_>>(),
            0x00100001,
            SHARE_ALL,
            0x02000000 | OPEN_REPARSE,
        )
        .unwrap();
        let user = Identity::current().unwrap();
        let creation = Creation::new(&user.sid).unwrap();
        let name = format!("ave-inheritance-{}", unique_suffix().unwrap());
        let root = super::super::recovery::open(
            &creation,
            &parent,
            &ascii(&name),
            CREATE,
            true,
            true,
            true,
        )
        .unwrap()
        .unwrap();
        let sessions = std::path::PathBuf::from(scratch)
            .join(&name)
            .join("sessions");
        let directory = open_directory(&creation, &root, "sessions", true).unwrap();
        let acl = private_acl(
            admission::read(&directory).unwrap().1,
            &user,
            Some((&private(&root, &user).unwrap(), true)),
        )
        .unwrap();
        let id = "12345678-1234-1234-1234-123456789abc";
        let folder = sessions.join(id);
        std::fs::create_dir(&folder).unwrap();
        // Keep the OS-produced ACLs. Substitute only the owner in memory.
        let simulate = |path: &std::path::Path, parent: &RawAcl, directory| {
            let file = open_absolute(
                &path.as_os_str().encode_wide().collect::<Vec<_>>(),
                READ_ONLY,
                SHARE_ALL,
                0x02000000 | OPEN_REPARSE,
            )
            .unwrap();
            let mut snapshot = read_descriptor(&file).unwrap().1;
            snapshot.owner = Some(super::super::root::ADMINISTRATORS.to_vec());
            SessionDataOwner::default()
                .check(snapshot, &user, parent, directory)
                .unwrap()
        };
        let inner = simulate(&folder, &acl, true);
        for (path, parent) in [
            (sessions.join(format!("{id}.jsonl")), &acl),
            (sessions.join(format!("{id}.meta.json")), &acl),
            (folder.join(journal::NAME), &inner),
        ] {
            std::fs::write(&path, b"{}\n").unwrap();
            simulate(&path, parent, false);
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
