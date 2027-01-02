//! The profile reservation spans a full index transaction. A private sibling
//! is the only database SQLite opens for writing. Keep the directory and old
//! generation pinned until the last authority check, even during uploads.
use super::{
    admission, configuration, descriptor::RawAcl, handles::*, identity::Identity,
    recovery::unique_suffix, replace,
};
use crate::{
    directory::{discard_home_entry, rename_home_entry},
    windows::*,
};

/// A clear is authorized by one observed database generation, or by an
/// explicit discard whose postcondition (absence) must still hold.
pub enum SearchReceipt {
    Present(String),
    Absent,
}

const DB: &str = "index.db";
const SIDECARS: [&str; 3] = ["index.db-wal", "index.db-shm", "index.db-journal"];

fn open(parent: &Handle, name: &str, access: u32, share: u32) -> Option<Option<Handle>> {
    let options = HomeOpen {
        access,
        share,
        disposition: OPEN,
        directory: false,
        no_reparse: true,
    };
    // OPEN never creates an entry. Names are fixed leaves or a generated nonce.
    unsafe { options.relative(parent, &ascii(name), std::ptr::null(), false) }.ok()
}

fn file(handle: &Handle, user: &Identity, acl: &RawAcl) -> Option<String> {
    replace::regular(handle).ok()?;
    replace::private_acl(read_descriptor(handle).ok()?.1, user, Some((acl, false))).ok()?;
    replace::stamp(handle).ok()
}

struct Boundary {
    path: Vec<u16>,
    directory: Handle,
    original: Option<(Handle, String)>,
    journals: Vec<(&'static str, Handle, String)>,
}

impl Boundary {
    fn enter(path: &[u16], create: bool, recovery: bool) -> Option<Option<Self>> {
        if !configuration::bound_home(&hex(path.iter().flat_map(|u| u.to_le_bytes())), path) {
            return None;
        }
        let user = Identity::current().ok()?;
        let chain = admission::pin_existing(path, &user).ok()?;
        replace::private_acl(admission::read(chain.home()).ok()?.1, &user, None).ok()?;
        let options = HomeOpen {
            access: READ_ONLY | TRAVERSE,
            share: PINNED_SHARE,
            disposition: if create { 3 } else { OPEN },
            directory: true,
            no_reparse: true,
        };
        let Some(directory) = Creation::new(&user.sid)
            .ok()?
            .relative(
                &options,
                chain.home(),
                &ascii("search"),
                true,
                "Search directory unavailable",
            )
            .ok()?
        else {
            return Some(None);
        };
        let mut b = Self {
            path: path.to_vec(),
            directory,
            original: None,
            journals: vec![],
        };
        let acl = b.verify(&user)?;
        if let Some(index) = open(&b.directory, DB, READ_ONLY, SHARE_READ)? {
            let stamp = file(&index, &user, &acl)?;
            b.original = Some((index, stamp));
        }
        for name in SIDECARS {
            if let Some(side) = open(&b.directory, name, READ_ONLY | DELETE, 0)? {
                if !recovery {
                    return None;
                }
                let stamp = file(&side, &user, &acl)?;
                b.journals.push((name, side, stamp));
            }
        }
        Some(Some(b))
    }

    fn verify(&self, user: &Identity) -> Option<RawAcl> {
        let chain = admission::pin_existing(&self.path, user).ok()?;
        chain.verify().ok()?;
        let root = replace::private_acl(admission::read(chain.home()).ok()?.1, user, None).ok()?;
        replace::private_acl(
            admission::read(&self.directory).ok()?.1,
            user,
            Some((&root, true)),
        )
        .ok()
    }

    fn finish(&mut self, discard: bool, live: &impl Fn() -> bool) -> Option<Option<Handle>> {
        let user = Identity::current().ok()?;
        let acl = self.verify(&user)?;
        for (name, side, stamp) in &self.journals {
            if !SIDECARS.contains(name) || &file(side, &user, &acl)? != stamp {
                return None;
            }
        }
        for name in SIDECARS {
            if !self.journals.iter().any(|f| f.0 == name)
                && open(&self.directory, name, READ_ONLY, SHARE_READ)?.is_some()
            {
                return None;
            }
        }
        // The NT rename requires delete sharing. Compare the exact file and
        // change clock after reopening, just as for transcript replacements.
        let stamp = self.original.take().map(|(_, s)| s);
        let current = if discard {
            open(&self.directory, DB, READ_ONLY | DELETE, 0)?
        } else {
            open(&self.directory, DB, READ_ONLY, SHARE_READ | 4)?
        };
        match (&current, &stamp) {
            (Some(handle), Some(expected)) if file(handle, &user, &acl)? == *expected => (),
            (None, None) => (),
            _ => return None,
        }
        for (_, side, _) in self.journals.drain(..) {
            live().then_some(())?;
            discard_home_entry(&side).then_some(())?;
        }
        Some(current)
    }
}

pub struct SearchStage {
    boundary: Boundary,
    name: String,
    pin: Option<Handle>,
    sealed: Option<Handle>,
}

impl SearchStage {
    pub fn begin(
        path: &[u16],
        rebuild: bool,
        expected: Option<&str>,
        live: &impl Fn() -> bool,
    ) -> Option<Self> {
        if rebuild && expected.is_some() {
            return None;
        }
        let boundary = Boundary::enter(path, true, rebuild)??;
        if !rebuild {
            // Compare the inventory with the file already pinned for copy and
            // commit. Checking the path before the stage opens would race.
            let (_, stamp) = boundary.original.as_ref()?;
            if expected.is_some_and(|generation| generation != stamp) {
                return None;
            }
        }
        let name = format!(".index-{}.tmp", unique_suffix().ok()?);
        let user = Identity::current().ok()?;
        let options = HomeOpen {
            access: READ_ONLY | WRITE_DATA,
            share: PINNED_SHARE,
            disposition: CREATE,
            directory: false,
            no_reparse: true,
        };
        let stage = Creation::new(&user.sid)
            .ok()?
            .relative(
                &options,
                &boundary.directory,
                &ascii(&name),
                true,
                "Search stage unavailable",
            )
            .ok()??;
        let s = Self {
            boundary,
            name,
            pin: Some(stage),
            sealed: None,
        };
        let stage = s.pin.as_ref()?;
        file(stage, &user, &s.boundary.verify(&user)?)?;
        if !rebuild {
            let original = &s.boundary.original.as_ref()?.0;
            use std::io::{Read, Write};
            let mut remaining = usize::try_from(size(original.raw()).ok()?).ok()?;
            if remaining == 0 {
                return None;
            }
            let mut input = configuration::borrowed_file(original);
            let mut output = configuration::borrowed_file(stage);
            let mut buffer = vec![0u8; remaining.min(512 * 1024)];
            while remaining > 0 {
                live().then_some(())?;
                let n = remaining.min(buffer.len());
                input.read_exact(&mut buffer[..n]).ok()?;
                output.write_all(&buffer[..n]).ok()?;
                remaining -= n;
            }
        }
        Some(s)
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    fn detach(&mut self) -> Option<Handle> {
        let user = Identity::current().ok()?;
        let acl = self.boundary.verify(&user)?;
        let pin = self.pin.as_ref()?;
        let identity = file(pin, &user, &acl)?;
        drop(self.pin.take());
        let handoff = open(&self.boundary.directory, &self.name, READ_ONLY | DELETE, 0)??;
        (file(&handoff, &user, &acl)? == identity).then_some(handoff)
    }

    pub fn seal(&mut self) -> Option<()> {
        let pin = self.pin.as_ref()?;
        flush(pin.raw()).ok()?;
        if size(pin.raw()).ok()? <= 0 {
            return None;
        }
        self.sealed = Some(self.detach()?);
        Some(())
    }

    pub fn publish(mut self, live: &impl Fn() -> bool) -> Option<SearchReceipt> {
        let stage = self.sealed.take()?;
        let result = (|| {
            let user = Identity::current().ok()?;
            file(&stage, &user, &self.boundary.verify(&user)?)?;
            let replace = self.boundary.finish(false, live)?.is_some();
            live().then_some(())?;
            rename_home_entry(&stage, &self.boundary.directory, &ascii(DB), replace).ok()
        })();
        if result.is_none() {
            discard_home_entry(&stage);
        }
        result?;
        // Stamp the renamed handle, never a file reopened by name. If this
        // fails the commit is durable but the marker must remain for repair.
        Some(SearchReceipt::Present(replace::stamp(&stage).ok()?))
    }

    pub fn clear_marker(
        path: &[u16],
        stamp: &str,
        receipt: SearchReceipt,
        live: &impl Fn() -> bool,
    ) -> Option<()> {
        if !configuration::bound_home(&hex(path.iter().flat_map(|u| u.to_le_bytes())), path) {
            return None;
        }
        let user = Identity::current().ok()?;
        let chain = admission::pin_existing(path, &user).ok()?;
        let parent = replace::open_directory(
            &Creation::new(&user.sid).ok()?,
            chain.home(),
            "sessions",
            false,
        )
        .ok()?;
        let marker = open(&parent, ".search-repair.json", READ_ONLY | DELETE, 0)??;
        chain.verify().ok()?;
        let root = replace::private_acl(admission::read(chain.home()).ok()?.1, &user, None).ok()?;
        let acl =
            replace::private_acl(admission::read(&parent).ok()?.1, &user, Some((&root, true)))
                .ok()?;
        (file(&marker, &user, &acl)? == stamp).then_some(())?;
        live().then_some(())?;
        // Verify after the marker is exclusively open. A present generation
        // remains pinned until deletion. Reject sidecars in either case.
        let boundary = Boundary::enter(path, false, false)?;
        let current = boundary.as_ref().and_then(|b| b.original.as_ref());
        match (receipt, current) {
            (SearchReceipt::Present(expected), Some((_, actual))) if expected == *actual => (),
            (SearchReceipt::Absent, None) => (),
            _ => return None,
        }
        live().then_some(())?;
        discard_home_entry(&marker).then_some(())
    }

    pub fn discard(path: &[u16], live: &impl Fn() -> bool) -> Option<SearchReceipt> {
        if let Some(mut boundary) = Boundary::enter(path, false, true)?
            && let Some(index) = boundary.finish(true, live)?
        {
            live().then_some(())?;
            discard_home_entry(&index).then_some(())?;
        }
        Some(SearchReceipt::Absent)
    }
}

impl Drop for SearchStage {
    fn drop(&mut self) {
        if let Some(stage) = self.sealed.take() {
            discard_home_entry(&stage);
        }
        if self.pin.is_some()
            && let Some(stage) = self.detach()
        {
            discard_home_entry(&stage);
        }
    }
}

#[test]
fn refuses_last_moment_disconnect_before_each_destructive_index_operation() {
    use super::recovery;
    use std::{fs, os::windows::ffi::OsStrExt, path::PathBuf};

    let Some(root) = std::env::var_os("AVE_TEST_TMP_ROOT") else {
        return;
    };
    let parent = PathBuf::from(root);
    let home_handle = open_absolute(
        &parent.as_os_str().encode_wide().collect::<Vec<_>>(),
        0x00100001,
        SHARE_ALL,
        0x02000000 | OPEN_REPARSE,
    )
    .unwrap();
    let creation = Creation::new(&Identity::current().unwrap().sid).unwrap();
    let name = format!("ave-search-{}", unique_suffix().unwrap());
    let home = parent.join(&name);
    let root = recovery::open(
        &creation,
        &home_handle,
        &ascii(&name),
        CREATE,
        true,
        true,
        true,
    )
    .unwrap()
    .unwrap();
    drop(root);
    let path: Vec<u16> = home.as_os_str().encode_wide().collect();
    let index = home.join("search").join(DB);
    let publish = |bytes: &[u8], allowed: bool| {
        let mut stage = SearchStage::begin(&path, true, None, &|| true).unwrap();
        write_all(stage.pin.as_ref().unwrap().raw(), bytes).unwrap();
        stage.seal().unwrap();
        let proof = stage.publish(&|| allowed);
        assert_eq!(proof.is_some(), allowed);
        proof
    };
    let original = publish(b"original", true).unwrap();
    publish(b"discarded", false);
    assert_eq!(fs::read(&index).unwrap(), b"original");
    assert!(SearchStage::discard(&path, &|| false).is_none());
    assert_eq!(fs::read(&index).unwrap(), b"original");
    let previous = super::profile::SearchIndexPin::acquire(&path)
        .unwrap()
        .generation()
        .unwrap();
    assert!(SearchStage::begin(&path, false, Some(&previous), &|| true).is_some());
    publish(b"original", true);
    assert!(SearchStage::begin(&path, false, Some(&previous), &|| true).is_none());
    let folder = home.join("sessions");
    fs::create_dir(&folder).unwrap();
    let marker = folder.join(".search-repair.json");
    fs::write(&marker, b"true").unwrap();
    let handle = open_absolute(
        &marker.as_os_str().encode_wide().collect::<Vec<_>>(),
        READ_ONLY,
        SHARE_ALL,
        OPEN_REPARSE,
    )
    .unwrap();
    let stamp = replace::stamp(&handle).unwrap();
    drop(handle);
    let replacement = publish(b"original", true).unwrap();
    assert!(SearchStage::clear_marker(&path, &stamp, original, &|| true).is_none());
    assert!(SearchStage::clear_marker(&path, &stamp, replacement, &|| false).is_none());
    assert_eq!(fs::read(&marker).unwrap(), b"true");
    let discarded = SearchStage::discard(&path, &|| true).unwrap();
    let restored = publish(b"restored", true).unwrap();
    assert!(SearchStage::clear_marker(&path, &stamp, discarded, &|| true).is_none());
    assert_eq!(fs::read(&marker).unwrap(), b"true");
    SearchStage::clear_marker(&path, &stamp, restored, &|| true).unwrap();
    SearchStage::discard(&path, &|| true).unwrap();
    crate::faults::remove_fixture_directory(&folder).unwrap();
    crate::faults::remove_fixture_directory(&home.join("search")).unwrap();
    crate::faults::remove_fixture_directory(&home).unwrap();
}
