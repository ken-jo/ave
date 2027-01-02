//! The profile uses a permanently empty rollback-mode database as a mutex.
//! No user SQL, paths or SQLite extensions are accepted by the private RPC.
use ave_windows_effects::ProfilePin;
use std::ffi::{CString, c_char, c_int, c_void};

type Db = *mut c_void;
#[link(name = "winsqlite3")]
unsafe extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        db: *mut Db,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_exec(
        db: Db,
        sql: *const c_char,
        cb: *const c_void,
        data: *mut c_void,
        error: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_get_autocommit(db: Db) -> c_int;
    fn sqlite3_close(db: Db) -> c_int;
}

struct Connection(Db);
impl Drop for Connection {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // No statement escapes sqlite3_exec. Closing rolls back the reservation.
            unsafe {
                sqlite3_close(self.0);
            }
        }
    }
}

pub(crate) struct Owner<'a> {
    turns: Turns,
    local_api: LocalApi,
    connection: Connection,
    pin: ProfilePin<'a>,
}

impl<'a> Owner<'a> {
    pub(crate) fn acquire(root: &str, units: &'a [u16], resume: bool) -> Option<Self> {
        let pin = ProfilePin::acquire(root, units)?;
        let name = CString::new(format!(
            r"{}\host-runtime\instance.sqlite",
            String::from_utf16(units).ok()?
        ))
        .ok()?;
        let connection = Connection::transaction(&name, if resume { RESUME } else { RESERVE })?;
        let owner = Self {
            connection,
            pin,
            turns: Turns::default(),
            local_api: LocalApi::default(),
        };
        owner.valid().then_some(owner)
    }

    pub(crate) fn turn(&mut self, session: String, ticket: u32) -> Option<u32> {
        if !self.valid() {
            return None;
        }
        self.turns.change(session, ticket)
    }

    pub(crate) fn local_api(&mut self, operation: LocalApiOperation, digest: &[u8; 64]) -> bool {
        if !self.valid() {
            self.local_api = LocalApi::default();
            return false;
        }
        self.local_api.apply(operation, digest)
    }

    pub(crate) fn valid(&self) -> bool {
        self.pin.valid() && unsafe { sqlite3_get_autocommit(self.connection.0) } == 0
    }
}

pub(crate) enum LocalApiOperation {
    Open,
    Check,
    Close,
}

// The registration belongs to this connection's profile reservation. Never
// restore it on resume, even for the same home. Only the digest reaches us.
#[derive(Default)]
struct LocalApi(Option<[u8; 64]>);

impl LocalApi {
    fn apply(&mut self, operation: LocalApiOperation, digest: &[u8; 64]) -> bool {
        if matches!(operation, LocalApiOperation::Open) {
            if self.0.is_some() {
                return false;
            }
            self.0 = Some(*digest);
            return true;
        }
        let Some(expected) = &self.0 else {
            return false;
        };
        // Compare the entire fixed-size digest without an early mismatch exit.
        let mut difference = 0u8;
        for (a, b) in expected.iter().zip(digest) {
            difference |= std::hint::black_box(a ^ b);
        }
        if difference != 0 {
            return false;
        }
        if matches!(operation, LocalApiOperation::Close) {
            self.0 = None;
        }
        true
    }
}

#[test]
fn local_api_registration_is_exclusive_and_dies_with_its_owner() {
    use LocalApiOperation::*;
    let digest = [b'a'; 64];
    let other = [b'b'; 64];
    let mut next = LocalApi::default();
    {
        let mut active = LocalApi::default();
        assert!(!active.apply(Check, &digest));
        assert!(!active.apply(Close, &digest));
        assert!(active.apply(Open, &digest));
        assert!(!active.apply(Open, &digest));
        assert!(!active.apply(Open, &other));
        for position in 0..digest.len() {
            let mut wrong = digest;
            wrong[position] = b'b';
            assert!(!active.apply(Check, &wrong));
            assert!(!active.apply(Close, &wrong));
        }
        assert!(active.apply(Check, &digest));
        assert!(!next.apply(Check, &digest));
        assert!(next.apply(Open, &other));
        assert!(active.apply(Close, &digest));
        assert!(!active.apply(Close, &digest));
        assert!(!active.apply(Check, &digest));
        assert!(active.apply(Open, &digest));
    }
    let mut resumed = LocalApi::default();
    assert!(!resumed.apply(Check, &digest));
    assert!(next.apply(Check, &other));
}

// Only the confirmed profile writer admits a turn. Its table dies with
// the connection. A delayed release must never evict a newer turn.
#[derive(Default)]
struct Turns {
    active: std::collections::HashMap<String, u32>,
    last: u32,
}

impl Turns {
    fn change(&mut self, session: String, ticket: u32) -> Option<u32> {
        if !ave_windows_effects::valid_session_id(&session) {
            return None;
        }
        if ticket != 0 {
            if self.active.get(&session) != Some(&ticket) {
                return None;
            }
            return self.active.remove(&session);
        }
        if self.active.len() >= 1024 || self.active.contains_key(&session) {
            return None;
        }
        self.last = self.last.checked_add(1)?;
        self.active.insert(session, self.last);
        Some(self.last)
    }
}

#[test]
fn a_turn_has_one_owner_until_the_exact_ticket_retires() {
    let mut turns = Turns::default();
    let a = "00000000-0000-0000-0000-000000000001";
    let b = "00000000-0000-0000-0000-000000000002";
    assert_eq!(turns.change("../x".into(), 0), None);
    let first = turns.change(a.into(), 0).unwrap();
    assert_eq!(turns.change(a.into(), 0), None);
    let other = turns.change(b.into(), 0).unwrap();
    assert_eq!(turns.change(b.into(), first), None);
    assert_eq!(turns.change(a.into(), first), Some(first));
    let next = turns.change(a.into(), 0).unwrap();
    assert_eq!(turns.change(a.into(), first), None);
    assert_eq!(turns.change(a.into(), 0), None);
    assert_eq!(turns.change(a.into(), next), Some(next));
    assert_eq!(turns.change(b.into(), other), Some(other));
    assert!(turns.active.is_empty());
}

// Reject any live legacy writer or survivor read guard. Then reserve
// the sole writer slot while allowing the host to attach its reader.
const RESERVE: &std::ffi::CStr = c"BEGIN EXCLUSIVE;ROLLBACK;BEGIN IMMEDIATE";

// The host of a lost core still holds its read guard. That guard refuses the
// exclusive probe of everyone else, so only this host can come back. The sole
// writer slot is free only after the lost core's connection is gone.
const RESUME: &std::ffi::CStr = c"BEGIN IMMEDIATE";

impl Connection {
    fn transaction(name: &std::ffi::CStr, sql: &std::ffi::CStr) -> Option<Self> {
        let mut connection = Connection(std::ptr::null_mut());
        // READWRITE | PRIVATECACHE. Only the boot host can create this file.
        if unsafe { sqlite3_open_v2(name.as_ptr(), &mut connection.0, 0x40002, std::ptr::null()) }
            != 0
        {
            return None;
        }
        if unsafe {
            sqlite3_exec(
                connection.0,
                sql.as_ptr(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        } != 0
        {
            return None;
        }
        Some(connection)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_survivor_read_guard_blocks_old_and_new_writers_until_host_exit() {
        let file =
            std::env::temp_dir().join(format!("ave-profile-lock-{}.sqlite", std::process::id()));
        std::fs::File::create_new(&file).unwrap();
        let path = CString::new(file.to_str().unwrap()).unwrap();
        let reserve = || Connection::transaction(&path, RESERVE);
        let legacy = || Connection::transaction(&path, c"BEGIN EXCLUSIVE");
        let old = legacy().unwrap();
        assert!(reserve().is_none());
        drop(old);
        let owner = reserve().unwrap();
        let reader =
            Connection::transaction(&path, c"BEGIN; SELECT count(*) FROM sqlite_schema").unwrap();
        assert!(legacy().is_none());
        assert!(reserve().is_none());
        let resume = || Connection::transaction(&path, RESUME);
        assert!(resume().is_none());
        drop(owner);
        assert!(legacy().is_none());
        assert!(reserve().is_none());
        let next = resume().unwrap();
        assert!(resume().is_none());
        assert!(legacy().is_none());
        assert!(reserve().is_none());
        drop(next);
        drop(reader);
        drop(reserve().unwrap());
        drop(legacy().unwrap());
        assert_eq!(std::fs::metadata(&file).unwrap().len(), 0);
        std::fs::remove_file(file).unwrap();
    }
}
