//! Volatile admission for one authenticated connection. On Windows the
//! profile reservation owns it. On Unix the host retains its SQLite lock.
use std::sync::atomic::{AtomicU32, Ordering};

#[derive(Default)]
pub(crate) struct SessionControl {
    turns: Turns,
    local_api: LocalApi,
    remote_turn: RemoteTurn,
}

impl SessionControl {
    pub(crate) fn turn(&mut self, session: String, ticket: u32) -> Option<u32> {
        self.turns.change(session, ticket)
    }

    pub(crate) fn local_api(&mut self, operation: LocalApiOperation, digest: &[u8; 64]) -> bool {
        self.local_api.apply(operation, digest)
    }

    pub(crate) fn remote_turn(
        &mut self,
        operation: RemoteTurnOperation,
        binding: &[u8; 64],
        ticket: u32,
    ) -> Option<u32> {
        self.remote_turn.apply(operation, binding, ticket)
    }

    #[cfg(windows)]
    pub(crate) fn revoke_access(&mut self) {
        self.local_api = LocalApi::default();
        self.remote_turn = RemoteTurn::default();
    }
}

// Match src/shared/session-id.ts and the Windows transcript writer.
#[cfg(windows)]
use ave_windows_effects::valid_session_id;

#[cfg(not(windows))]
use portable_session_id as valid_session_id;

#[cfg(any(not(windows), test))]
fn portable_session_id(id: &str) -> bool {
    if id.len() > 255 - ".jsonl".len() {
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

#[test]
fn turn_ids_match_the_transcript_contract() {
    let id = "00000000-0000-0000-0000-00000000000a";
    for (candidate, expected) in [
        (id.to_owned(), true),
        (format!("sub-a1-{id}"), true),
        (format!("a2a-wire-abc-{id}"), true),
        (format!("sub-{}-{id}", "x".repeat(208)), true),
        (format!("sub-{}-{id}", "x".repeat(209)), false),
        (format!("sub--{id}"), false),
        (format!("a2a-wire-../-{id}"), false),
        (id.to_uppercase(), false),
        (id.replace('-', "0"), false),
    ] {
        assert_eq!(portable_session_id(&candidate), expected);
        #[cfg(windows)]
        assert_eq!(valid_session_id(&candidate), expected);
    }
}

// Compare the entire fixed-size digest without an early mismatch exit.
fn same_digest(expected: &[u8; 64], presented: &[u8; 64]) -> bool {
    let mut difference = 0u8;
    for (a, b) in expected.iter().zip(presented) {
        difference |= std::hint::black_box(a ^ b);
    }
    difference == 0
}

pub(crate) enum RemoteTurnOperation {
    Register,
    Cancel,
    Finish,
}

struct ActiveRemoteTurn {
    binding: [u8; 64],
    ticket: u32,
    cancelled: bool,
}

// Only the sequence survives a reconnect to this process. A replacement
// daemon has a new authenticated channel and a new host epoch.
fn next_remote_ticket(last: &AtomicU32) -> Option<u32> {
    let previous = last
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .ok()?;
    Some(previous + 1)
}

#[derive(Default)]
struct RemoteTurn(Option<ActiveRemoteTurn>);

impl RemoteTurn {
    fn apply(
        &mut self,
        operation: RemoteTurnOperation,
        binding: &[u8; 64],
        ticket: u32,
    ) -> Option<u32> {
        use RemoteTurnOperation::*;
        match (operation, &mut self.0) {
            (Register, None) if ticket == 0 => {
                static LAST: AtomicU32 = AtomicU32::new(0);
                let ticket = next_remote_ticket(&LAST)?;
                self.0 = Some(ActiveRemoteTurn {
                    binding: *binding,
                    ticket,
                    cancelled: false,
                });
                Some(ticket)
            }
            (op @ (Cancel | Finish), Some(active))
                if active.ticket == ticket && same_digest(&active.binding, binding) =>
            {
                // Cancellation only marks the slot. Only finish can release it.
                if matches!(op, Finish) {
                    self.0 = None;
                } else if !active.cancelled {
                    active.cancelled = true;
                }
                Some(ticket)
            }
            _ => None,
        }
    }
}

#[test]
fn remote_turn_stays_exclusive_until_the_bound_ticket_finishes() {
    use RemoteTurnOperation::*;
    let mut first = RemoteTurn::default();
    let a = [b'a'; 64];
    let mut b = a;
    b[63] = b'b';
    assert_eq!(first.apply(Register, &a, 1), None);
    assert_eq!(first.apply(Cancel, &a, 0), None);
    assert_eq!(first.apply(Finish, &a, 0), None);
    let ticket = first.apply(Register, &a, 0).unwrap();
    assert_ne!(ticket, 0);
    let mut other = RemoteTurn::default();
    let foreign = other.apply(Register, &a, 0).unwrap();
    assert_ne!(ticket, foreign);
    for op in [Cancel, Finish] {
        assert_eq!(first.apply(op, &b, ticket), None);
    }
    assert_eq!(first.apply(Cancel, &a, foreign), None);
    assert_eq!(first.apply(Finish, &a, foreign), None);
    assert!(!first.0.as_ref().unwrap().cancelled);
    for _ in 0..2 {
        assert_eq!(first.apply(Cancel, &a, ticket), Some(ticket));
        assert!(first.0.as_ref().unwrap().cancelled);
        assert_eq!(first.apply(Register, &b, 0), None);
    }
    assert_eq!(first.apply(Finish, &a, ticket), Some(ticket));
    assert_eq!(first.apply(Finish, &a, ticket), None);
    let next = first.apply(Register, &a, 0).unwrap();
    assert_ne!(ticket, next);
    assert_eq!(first.apply(Cancel, &a, ticket), None);
    assert_eq!(first.apply(Finish, &a, ticket), None);
    assert_eq!(first.apply(Finish, &a, next), Some(next));
    assert_eq!(other.apply(Finish, &a, foreign), Some(foreign));
}

#[test]
fn remote_turn_tickets_never_wrap() {
    let last = AtomicU32::new(u32::MAX - 1);
    assert_eq!(next_remote_ticket(&last), Some(u32::MAX));
    assert_eq!(next_remote_ticket(&last), None);
    assert_eq!(next_remote_ticket(&last), None);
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
        if !same_digest(expected, digest) {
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
        if !valid_session_id(&session) {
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
