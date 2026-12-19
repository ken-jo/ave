//! Ends every process whose Seatbelt sandbox carries one Ave holder label (README.md). No crates; libSystem only.
//!
//!   ave-holder-sweep sweep <label> <control>   signal every member, repeat until two passes in a row find none
//!   ave-holder-sweep watch <label> <control>   ignore HUP, INT, TERM and PIPE; read stdin to EOF; then `sweep`
//!   ave-holder-sweep prove <label> <control>   check that a stale identity of one member is refused; signal nothing
//!
//! A member is a process whose sandbox allows `mach-lookup` of <label> and denies it for <control>; an unsandboxed
//! process allows both, so the control removes it. The checks and signal use one audit token built from the pid and its
//! pid version, and the identity is read again after the checks, so a recycled pid is never signalled.
//!
//! Exit: 0 clean (sweep) or proven (prove); 3 members remained after the pass bound; 4 a member refused the signal;
//! 5 not proven; 64 usage; 70 the process list or a process query failed.
use std::collections::HashSet;
use std::ffi::{CString, c_char, c_int, c_void};
use std::io::{Read, Write};

#[repr(C)]
#[derive(Clone, Copy)]
struct AuditToken {
    val: [u32; 8],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Membership {
    Member,
    NotMember,
    Retry,
}

struct MemberPass {
    found: Vec<(c_int, AuditToken)>,
    incomplete: bool,
    zombies: HashSet<ZombieIdentity>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SweepStep {
    Continue { clean: usize, pause: bool },
    Clean,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct ZombieIdentity {
    pid: c_int,
    started_seconds: i64,
    started_microseconds: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ZombieState {
    Zombie(ZombieIdentity),
    NotZombie,
    Unknown,
}

// Prefix of struct kinfo_proc: extern_proc begins with the process start time union.
#[repr(C)]
#[derive(Clone, Copy)]
struct KinfoProcPrefix {
    started_seconds: i64,
    started_microseconds: i32,
    start_padding: i32,
    address_space: usize,
    signal_actions: usize,
    flags: i32,
    status: i8,
}

// struct proc_uniqidentifierinfo (xnu bsd/sys/proc_info.h; not in the public SDK headers).
#[repr(C)]
struct ProcUniqIdentifierInfo {
    uuid: [u8; 16],
    uniqueid: u64,
    puniqueid: u64,
    idversion: i32,
    orig_ppidversion: i32,
    reserve2: u64,
    reserve3: u64,
}

// struct proc_bsdshortinfo (<sys/proc_info.h>).
#[repr(C)]
struct ProcBsdShortInfo {
    pid: u32,
    ppid: u32,
    pgid: u32,
    status: u32,
    comm: [c_char; 16],
    flags: u32,
    uid: u32,
    gid: u32,
    ruid: u32,
    rgid: u32,
    svuid: u32,
    svgid: u32,
    rfu: u32,
}

const PROC_PIDT_SHORTBSDINFO: c_int = 13;
const PROC_PIDUNIQIDENTIFIERINFO: c_int = 17;
const CTL_KERN: c_int = 1;
const KERN_PROC: c_int = 14;
const KERN_PROC_PID: c_int = 1;
const SZOMB: i8 = 5;
const SANDBOX_FILTER_GLOBAL_NAME: c_int = 2;
const SIGHUP: c_int = 1;
const SIGINT: c_int = 2;
const SIGKILL: c_int = 9;
const SIGPIPE: c_int = 13;
const SIGTERM: c_int = 15;
const SIG_IGN: usize = 1;
const ESRCH: i32 = 3;
const PASS_BOUND: usize = 50;
const LIST_ATTEMPTS: usize = 8;
const PASS_PAUSE_MICROS: u32 = 5_000;

unsafe extern "C" {
    static SANDBOX_CHECK_NO_REPORT: c_int;
    fn proc_listallpids(buffer: *mut c_void, buffersize: c_int) -> c_int;
    fn proc_pidinfo(pid: c_int, flavor: c_int, arg: u64, buffer: *mut c_void, buffersize: c_int) -> c_int;
    fn sysctl(
        name: *mut c_int,
        namelen: u32,
        oldp: *mut c_void,
        oldlenp: *mut usize,
        newp: *mut c_void,
        newlen: usize,
    ) -> c_int;
    // Variadic on purpose: on arm64 macOS the name argument then goes on the stack, where the C function reads it.
    fn sandbox_check_by_audit_token(token: AuditToken, operation: *const c_char, kind: c_int, ...) -> c_int;
    fn proc_signal_with_audittoken(token: *const AuditToken, sig: c_int) -> c_int;
    fn getpid() -> c_int;
    fn usleep(micros: u32) -> c_int;
    fn signal(sig: c_int, handler: usize) -> usize;
}

fn say(line: &str) {
    // Ave reads these lines; a closed stdout must not turn into a different exit code.
    let _ = writeln!(std::io::stdout().lock(), "{line}");
}

fn pids() -> Option<Vec<c_int>> {
    for _ in 0..LIST_ATTEMPTS {
        let count = unsafe { proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return None;
        }
        let capacity = count as usize + 256;
        let mut buffer = vec![0 as c_int; capacity];
        let got = unsafe { proc_listallpids(buffer.as_mut_ptr().cast(), (capacity * size_of::<c_int>()) as c_int) };
        if got <= 0 {
            return None;
        }
        if (got as usize) < capacity {
            buffer.truncate(got as usize);
            return Some(buffer);
        }
    }
    None // the list kept outgrowing the buffer
}

// None: the process went away between the list and the query.
fn token(pid: c_int) -> Option<AuditToken> {
    let mut uniq = std::mem::MaybeUninit::<ProcUniqIdentifierInfo>::zeroed();
    let mut short = std::mem::MaybeUninit::<ProcBsdShortInfo>::zeroed();
    let uniq_size = size_of::<ProcUniqIdentifierInfo>() as c_int;
    let short_size = size_of::<ProcBsdShortInfo>() as c_int;
    let a = unsafe { proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0, uniq.as_mut_ptr().cast(), uniq_size) };
    let b = unsafe { proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, short.as_mut_ptr().cast(), short_size) };
    if a != uniq_size || b != short_size {
        return None;
    }
    let (uniq, short) = unsafe { (uniq.assume_init(), short.assume_init()) };
    Some(AuditToken { val: [0, short.uid, short.gid, short.ruid, short.rgid, pid as u32, 0, uniq.idversion as u32] })
}

fn zombie_state(pid: c_int) -> ZombieState {
    let mut name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid];
    let mut size = 0usize;
    if unsafe {
        sysctl(
            name.as_mut_ptr(),
            name.len() as u32,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || size < size_of::<KinfoProcPrefix>()
    {
        return ZombieState::Unknown;
    }
    let mut buffer = vec![0u8; size];
    if unsafe {
        sysctl(
            name.as_mut_ptr(),
            name.len() as u32,
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    } != 0
        || size < size_of::<KinfoProcPrefix>()
    {
        return ZombieState::Unknown;
    }
    let process = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<KinfoProcPrefix>()) };
    if process.status == SZOMB {
        ZombieState::Zombie(ZombieIdentity {
            pid,
            started_seconds: process.started_seconds,
            started_microseconds: process.started_microseconds,
        })
    } else {
        ZombieState::NotZombie
    }
}

fn check(token: &AuditToken, name: &CString) -> c_int {
    let filter = SANDBOX_FILTER_GLOBAL_NAME | unsafe { SANDBOX_CHECK_NO_REPORT };
    unsafe { sandbox_check_by_audit_token(*token, c"mach-lookup".as_ptr(), filter, name.as_ptr()) }
}

fn classify_membership(label_check: c_int, control_check: c_int, token_unchanged: bool) -> Membership {
    match (label_check, control_check) {
        (0, 1) if token_unchanged => Membership::Member,
        (0, 0) | (1, 0) | (1, 1) => Membership::NotMember,
        _ => Membership::Retry,
    }
}

fn classify_missing_token(zombie: ZombieState, previous_zombies: &HashSet<ZombieIdentity>) -> Membership {
    match zombie {
        ZombieState::Zombie(identity) if previous_zombies.contains(&identity) => Membership::NotMember,
        ZombieState::Zombie(_) | ZombieState::NotZombie | ZombieState::Unknown => Membership::Retry,
    }
}

fn advance_sweep(clean: usize, member_count: usize, incomplete: bool) -> SweepStep {
    if member_count == 0 && !incomplete {
        let clean = clean + 1;
        if clean == 2 {
            SweepStep::Clean
        } else {
            SweepStep::Continue { clean, pause: false }
        }
    } else {
        SweepStep::Continue { clean: 0, pause: true }
    }
}

fn membership(pid: c_int, first: &AuditToken, label: &CString, control: &CString) -> Membership {
    let label_check = check(first, label);
    let control_check = check(first, control);
    let token_unchanged = token(pid).is_some_and(|again| again.val == first.val);
    classify_membership(label_check, control_check, token_unchanged)
}

// Members of one pass, each with the token its checks used.
fn members(label: &CString, control: &CString, previous_zombies: &HashSet<ZombieIdentity>) -> Option<MemberPass> {
    let me = unsafe { getpid() };
    let mut found = Vec::new();
    let mut incomplete = false;
    let mut zombies = HashSet::new();
    for pid in pids()? {
        if pid <= 1 || pid == me {
            continue;
        }
        let Some(token) = token(pid) else {
            let zombie = zombie_state(pid);
            if matches!(classify_missing_token(zombie, previous_zombies), Membership::Retry) {
                incomplete = true;
            }
            if let ZombieState::Zombie(identity) = zombie {
                zombies.insert(identity);
            }
            continue;
        };
        match membership(pid, &token, label, control) {
            Membership::Member => found.push((pid, token)),
            Membership::NotMember => {}
            Membership::Retry => incomplete = true,
        }
    }
    Some(MemberPass { found, incomplete, zombies })
}

// Ok(()) signalled or already gone; Err(()) the kernel refused for another reason.
#[cfg(not(feature = "fixture"))]
fn kill(token: &AuditToken) -> Result<(), ()> {
    if unsafe { proc_signal_with_audittoken(token, SIGKILL) } == 0 {
        return Ok(());
    }
    if std::io::Error::last_os_error().raw_os_error() == Some(ESRCH) { Ok(()) } else { Err(()) }
}

// The test variant finds members and reports them signalled, but signals nothing.
#[cfg(feature = "fixture")]
fn kill(_token: &AuditToken) -> Result<(), ()> {
    Ok(())
}

fn sweep(label: &CString, control: &CString) -> i32 {
    let mut clean = 0;
    let mut signalled = 0usize;
    let mut previous_zombies = HashSet::new();
    for round in 0..PASS_BOUND {
        let Some(pass) = members(label, control, &previous_zombies) else {
            say(&format!("result failed signalled={signalled}"));
            return 70;
        };
        previous_zombies = pass.zombies;
        let found = pass.found;
        let refused = found.iter().filter(|(_, token)| kill(token).is_err()).count();
        signalled += found.len() - refused;
        say(&format!("pass {round} members={} refused={refused}", found.len()));
        if refused > 0 {
            say(&format!("result refused signalled={signalled}"));
            return 4;
        }
        match advance_sweep(clean, found.len(), pass.incomplete) {
            SweepStep::Clean => {
                say(&format!("result clean signalled={signalled}"));
                return 0;
            }
            SweepStep::Continue { clean: next, pause } => {
                clean = next;
                if pause {
                    unsafe { usleep(PASS_PAUSE_MICROS) };
                }
            }
        }
    }
    say(&format!("result unclean signalled={signalled}"));
    3
}

// The kernel must refuse a token whose pid version is stale: the check denies or errors (never allows), the signal
// fails with ESRCH, and the process is still a member afterwards.
fn prove(label: &CString, control: &CString) -> i32 {
    let Some(pass) = members(label, control, &HashSet::new()) else {
        say("result failed");
        return 70;
    };
    let Some((pid, member)) = pass.found.first() else {
        say("result unproven members=0");
        return 5;
    };
    let mut stale = *member;
    stale.val[7] = stale.val[7].wrapping_add(1);
    let check_refused = check(&stale, label) != 0;
    let signal_refused = unsafe { proc_signal_with_audittoken(&stale, SIGKILL) } != 0
        && std::io::Error::last_os_error().raw_os_error() == Some(ESRCH);
    let still_member = token(*pid).is_some_and(|again| again.val == member.val && matches!(membership(*pid, &again, label, control), Membership::Member));
    let proven = check_refused && signal_refused && still_member;
    say(&format!("result {} check={check_refused} signal={signal_refused} member={still_member}", if proven { "proven" } else { "unproven" }));
    if proven { 0 } else { 5 }
}

fn valid_name(name: &str) -> bool {
    let rest = name.strip_prefix("dev.ave.holder.").unwrap_or("");
    (1..=96).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.')
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{
        Membership, SweepStep, ZombieIdentity, ZombieState, advance_sweep, classify_membership,
        classify_missing_token,
    };

    const ZOMBIE_A: ZombieIdentity = ZombieIdentity {
        pid: 101,
        started_seconds: 1_000,
        started_microseconds: 1,
    };
    const ZOMBIE_B: ZombieIdentity = ZombieIdentity {
        pid: 102,
        started_seconds: 1_001,
        started_microseconds: 2,
    };

    #[test]
    fn an_unchanged_identity_requires_the_exact_member_pattern() {
        assert_eq!(classify_membership(0, 1, true), Membership::Member);
        for checks in [(0, 0), (1, 0), (1, 1)] {
            assert_eq!(classify_membership(checks.0, checks.1, true), Membership::NotMember);
        }
        for checks in [
            (-1, -1), (-1, 0), (-1, 1), (-1, 2),
            (0, -1), (0, 2),
            (1, -1), (1, 2),
            (2, -1), (2, 0), (2, 1), (2, 2),
        ] {
            assert_eq!(classify_membership(checks.0, checks.1, true), Membership::Retry);
        }
    }

    #[test]
    fn a_changed_or_gone_identity_only_preserves_definite_non_members() {
        for checks in [(0, 0), (1, 0), (1, 1)] {
            assert_eq!(classify_membership(checks.0, checks.1, false), Membership::NotMember);
        }
        for checks in [
            (0, 1),
            (-1, -1), (-1, 0), (-1, 1), (-1, 2),
            (0, -1), (0, 2),
            (1, -1), (1, 2),
            (2, -1), (2, 0), (2, 1), (2, 2),
        ] {
            assert_eq!(classify_membership(checks.0, checks.1, false), Membership::Retry);
        }
    }

    #[test]
    fn disappearing_labelled_identities_cannot_form_a_clean_streak() {
        let classification = classify_membership(0, 1, false);
        assert_eq!(classification, Membership::Retry);
        let mut clean = 0;
        for _ in 0..2 {
            match advance_sweep(clean, 0, matches!(classification, Membership::Retry)) {
                SweepStep::Continue { clean: next, pause: true } => clean = next,
                step => panic!("disappearing labelled identity advanced the sweep: {step:?}"),
            }
        }
        assert_eq!(clean, 0);
    }

    #[test]
    fn two_complete_empty_passes_finish_the_sweep() {
        let SweepStep::Continue { clean, pause: false } = advance_sweep(0, 0, false) else {
            panic!("first complete empty pass did not start a clean streak");
        };
        assert_eq!(advance_sweep(clean, 0, false), SweepStep::Clean);
    }

    #[test]
    fn a_persistent_zombie_can_reach_clean_after_its_first_sighting() {
        let zombie = ZombieState::Zombie(ZOMBIE_A);
        let mut previous = HashSet::new();
        assert_eq!(classify_missing_token(zombie, &previous), Membership::Retry);
        assert_eq!(
            advance_sweep(0, 0, true),
            SweepStep::Continue {
                clean: 0,
                pause: true,
            }
        );

        previous.insert(ZOMBIE_A);
        assert_eq!(classify_missing_token(zombie, &previous), Membership::NotMember);
        let SweepStep::Continue { clean, pause: false } = advance_sweep(0, 0, false) else {
            panic!("the second zombie sighting did not start a clean streak");
        };
        assert_eq!(advance_sweep(clean, 0, false), SweepStep::Clean);
    }

    #[test]
    fn a_first_sighting_zombie_is_incomplete() {
        assert_eq!(
            classify_missing_token(ZombieState::Zombie(ZOMBIE_A), &HashSet::new()),
            Membership::Retry
        );
    }

    #[test]
    fn a_new_zombie_each_pass_never_reaches_clean() {
        let mut clean = 0;
        let mut previous = HashSet::new();
        for zombie in [
            ZOMBIE_A,
            ZOMBIE_B,
            ZombieIdentity {
                pid: 103,
                started_seconds: 1_002,
                started_microseconds: 3,
            },
        ] {
            assert_eq!(
                classify_missing_token(ZombieState::Zombie(zombie), &previous),
                Membership::Retry
            );
            match advance_sweep(clean, 0, true) {
                SweepStep::Continue { clean: next, pause: true } => clean = next,
                step => panic!("a new zombie advanced the sweep: {step:?}"),
            }
            previous.clear();
            previous.insert(zombie);
        }
        assert_eq!(clean, 0);
    }

    #[test]
    fn an_unknown_zombie_state_is_incomplete() {
        assert_eq!(
            classify_missing_token(ZombieState::Unknown, &HashSet::new()),
            Membership::Retry
        );
        assert_eq!(
            classify_missing_token(ZombieState::Unknown, &HashSet::from([ZOMBIE_A])),
            Membership::Retry
        );
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 || !valid_name(&args[2]) || !valid_name(&args[3]) || args[2] == args[3] {
        std::process::exit(64);
    }
    let (Ok(label), Ok(control)) = (CString::new(args[2].as_str()), CString::new(args[3].as_str())) else {
        std::process::exit(64);
    };
    let code = match args[1].as_str() {
        "sweep" => sweep(&label, &control),
        "prove" => prove(&label, &control),
        "watch" => {
            for sig in [SIGHUP, SIGINT, SIGTERM, SIGPIPE] {
                unsafe { signal(sig, SIG_IGN) };
            }
            let mut sink = [0u8; 256];
            let mut stdin = std::io::stdin().lock();
            while matches!(stdin.read(&mut sink), Ok(n) if n > 0) {}
            sweep(&label, &control)
        }
        _ => 64,
    };
    std::process::exit(code);
}
