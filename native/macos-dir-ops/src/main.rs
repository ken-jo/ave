// Held-directory operations for the approved file boundary.
// Protocol: ../README.md. Permission ordering: docs/architecture/permission-decision-tree.md.
mod copy;
mod darwin;
mod entry;
mod recovery;

use darwin::*;
use entry::*;
use std::ffi::{CStr, CString};
use std::io::{self, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::process::ExitCode;

const DONE: u8 = 0;
const USAGE: u8 = 2;
const REFUSED: u8 = 3;
const FAILED: u8 = 4;

fn say(line: &str) {
    // The standard runtime ignores SIGPIPE. Even when an output write fails,
    // keep running the transaction/cleanup and respond to the owner's stdin.
    let mut output = io::stdout().lock();
    let _ = writeln!(output, "{line}");
    let _ = output.flush();
}

fn done(line: &str) -> u8 {
    say(line);
    DONE
}

fn failed(code: i32) -> u8 {
    say(&format!("failed {}", errno_name(code)));
    FAILED
}

fn refused(reason: &str) -> u8 {
    say(&format!("refused {reason}"));
    REFUSED
}

fn hang() {
    loop {
        std::thread::park();
    }
}

fn proceed(step: &str) -> bool {
    if cfg!(feature = "never-ready") && step == "ready" {
        hang();
    }
    say(step);
    if cfg!(feature = "ignores-eof") && step == "copied" {
        hang();
    }
    read_input()
}

fn decimal(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || (bytes.len() > 1 && bytes[0] == b'0') {
        return None;
    }
    bytes.iter().try_fold(0_u64, |number, &digit| {
        if !digit.is_ascii_digit() {
            return None;
        }
        number.checked_mul(10)?.checked_add(u64::from(digit - b'0'))
    })
}

#[derive(Clone, Copy)]
struct Token {
    dev: u64,
    ino: u64,
    birth: u64,
}

impl Token {
    fn parse(text: &CStr) -> Option<Self> {
        let mut fields = text.to_bytes().splitn(4, |&b| b == b':');
        let dev = decimal(fields.next()?)?;
        let ino = decimal(fields.next()?)?;
        let class = fields.next()?;
        let value = fields.next()?;
        if class.is_empty()
            || !class.iter().all(u8::is_ascii_lowercase)
            || value.is_empty()
            || value.iter().any(|b| b" \t\r\n".contains(b))
        {
            return None;
        }
        let birth = if class == b"birth" {
            let birth = decimal(value)?;
            if birth == 0 {
                return None;
            }
            birth
        } else {
            0
        };
        Some(Self { dev, ino, birth })
    }

    fn matches(self, info: &Stat) -> bool {
        info.kind() == S_IFREG
            && info.dev as u64 == self.dev
            && info.ino == self.ino
            && self.birth != 0
            && info.birth.nanos() == self.birth
    }

    fn matches_fd(self, fd: BorrowedFd<'_>) -> bool {
        stat(fd).is_ok_and(|info| self.matches(&info))
    }

    fn stamp(self) -> Stat {
        let mut info = Stat::default();
        info.dev = self.dev as i32;
        info.ino = self.ino;
        info.mode = S_IFREG;
        info.birth = Timespec {
            sec: (self.birth / 1_000_000_000) as i64,
            nsec: (self.birth % 1_000_000_000) as i64,
        };
        info
    }
}

fn token_text(info: &Stat) -> String {
    let birth = info.birth.nanos();
    let dev = info.dev as u64;
    let ino = info.ino;
    if birth == 0 {
        format!("{dev}:{ino}:none:-")
    } else {
        format!("{dev}:{ino}:birth:{birth}")
    }
}

fn say_token(frame: &str, info: &Stat) {
    say(&format!("{frame} {}", token_text(info)));
}

const EXPECT: usize = 0;
const CONTENT: usize = 1;
const WRITER: usize = 2;
const RENAMED_WRITER: usize = 3;
const RETIRE: usize = 4;
const LENGTH: usize = 5;
const DIGEST: usize = 6;
const KEEP_RECORDS: usize = 7;
const OPTION_NAMES: [(&[u8], bool); 8] = [
    (b"--expect", true),
    (b"--content", true),
    (b"--writer", true),
    (b"--renamed-writer", true),
    (b"--retire", false),
    (b"--length", true),
    (b"--digest", true),
    (b"--keep-records", false),
];

type Args<'a> = [&'a CStr];

fn options<'a>(args: &Args<'a>, allowed: &[usize]) -> Option<[Option<&'a CStr>; 8]> {
    let mut values = [None; 8];
    let mut args = args.iter().copied();
    while let Some(arg) = args.next() {
        let index = OPTION_NAMES
            .iter()
            .position(|&(name, _)| name == arg.to_bytes())?;
        if !allowed.contains(&index) || values[index].is_some() {
            return None;
        }
        values[index] = Some(if OPTION_NAMES[index].1 {
            args.next()?
        } else {
            arg
        });
    }
    Some(values)
}

fn expected_file(args: &Args<'_>) -> Option<Token> {
    Token::parse(options(args, &[EXPECT])?[EXPECT]?)
}

fn lowercase_hex(bytes: &[u8], length: usize) -> bool {
    bytes.len() == length
        && bytes
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

fn fingerprint_text(text: &CStr) -> bool {
    let fields: Vec<_> = text.to_bytes().split(|&b| b == b':').collect();
    matches!(fields.as_slice(), [size, mtime, head, tail] if decimal(size).is_some() && decimal(mtime).is_some()
        && lowercase_hex(head, 64) && lowercase_hex(tail, 64))
}

fn plain_name(name: &CStr) -> bool {
    let bytes = name.to_bytes();
    (1..=255).contains(&bytes.len()) && !bytes.contains(&b'/') && bytes != b"." && bytes != b".."
}

fn hidden_name(name: &CStr) -> bool {
    let bytes = name.to_bytes();
    bytes.len() == 42
        && bytes[0] == b'.'
        && lowercase_hex(&bytes[1..33], 32)
        && &bytes[33..] == b".removing"
}

fn record_name(name: &CStr) -> bool {
    let bytes = name.to_bytes();
    bytes.len() == 45 && lowercase_hex(&bytes[..32], 32) && &bytes[32..] == b".cleanup.json"
}

fn hold_directory(args: &Args<'_>, what: &str) -> Result<OwnedFd, u8> {
    let path = args[0];
    let Some(device) = decimal(args[1].to_bytes()) else {
        return Err(USAGE);
    };
    let Some(inode) = decimal(args[2].to_bytes()) else {
        return Err(USAGE);
    };
    if !path.to_bytes().starts_with(b"/") {
        return Err(USAGE);
    }
    let fd = open_dir(path).map_err(|code| match code {
        ENOENT | ENOTDIR | ELOOP | EACCES | EPERM => refused(what),
        _ => failed(code),
    })?;
    let info = stat(fd.as_fd()).map_err(failed)?;
    if info.kind() != S_IFDIR || info.dev as u64 != device || info.ino != inode {
        return Err(refused(what));
    }
    Ok(fd)
}

fn hold_pair(args: &Args<'_>) -> Result<(OwnedFd, OwnedFd), u8> {
    Ok((
        hold_directory(args, "from")?,
        hold_directory(&args[4..], "to")?,
    ))
}

fn run_rename(args: &Args<'_>) -> u8 {
    let name = args[3];
    let target = args[7];
    if !plain_name(name) || !plain_name(target) {
        return USAGE;
    }
    let Some(expected) = expected_file(&args[8..]) else {
        return USAGE;
    };
    let (from, to) = match hold_pair(args) {
        Ok(pair) => pair,
        Err(status) => return status,
    };
    let (from, to) = (from.as_fd(), to.as_fd());
    if !proceed("ready") {
        return done("cancelled");
    }
    let fd = match open_regular(from, name) {
        Ok(fd) => fd,
        Err(ENOENT | ELOOP) => return refused("source"),
        Err(code) => return failed(code),
    };
    let fd = fd.as_fd();
    let info = match stat(fd) {
        Ok(info) => info,
        Err(code) => return failed(code),
    };
    if !expected.matches_fd(fd) || !names_entry(from, name, fd, false) {
        return refused("source");
    }
    match named_stat(to, target) {
        Ok(info) if info.kind() != S_IFREG => return refused("target"),
        Ok(_) | Err(ENOENT) => (),
        Err(code) => return failed(code),
    }
    if !absent(to, target) {
        return done("replace");
    }
    match mutate(from, name, fd, Change::move_to(to, target, &info), None) {
        Ok(Removed::Done) => {
            let Ok(moved) = stat(fd) else {
                return failed(EIO);
            };
            say_token("published", &moved);
            done("committed")
        }
        Err(EXDEV) => done("cross-volume"),
        Err(EEXIST | ESTALE) => refused("target"),
        Err(code) => failed(code),
        Ok(Removed::Absent) => failed(ENOENT),
    }
}

fn remove_staged(dir: BorrowedFd<'_>, name: &CStr, stamp: &Stat) -> SysResult<Option<Removed>> {
    let fd = match open_entry(dir, name, O_RDONLY | O_SYMLINK | O_NONBLOCK | O_CLOEXEC, 0) {
        Ok(fd) => fd,
        Err(ENOENT) => return Ok(Some(Removed::Absent)),
        Err(code) => return Err(code),
    };
    let info = stat(fd.as_fd())?;
    if !matches!(info.kind(), S_IFREG | S_IFLNK) || !same_stamp(&info, stamp) {
        return Ok(None);
    }
    mutate(
        dir,
        name,
        fd.as_fd(),
        Change {
            allow_links: true,
            ..Change::retire()
        },
        None,
    )
    .map(Some)
}

fn run_remove(args: &Args<'_>) -> u8 {
    let name = args[3];
    if !plain_name(name) || record_name(name) {
        return USAGE;
    }
    let Some(expected) = expected_file(&args[4..]) else {
        return USAGE;
    };
    let dir = match hold_directory(args, "from") {
        Ok(dir) => dir,
        Err(status) => return status,
    };
    let dir = dir.as_fd();
    if !proceed("ready") {
        return done("cancelled");
    }
    match named_stat(dir, name) {
        Ok(info) if info.kind() == S_IFDIR => return failed(EISDIR),
        Ok(_) => (),
        Err(ENOENT) => return done("absent"),
        Err(code) => return failed(code),
    }
    let stamp = expected.stamp();
    if stamp.dev as u64 != expected.dev {
        return refused("source");
    }
    match remove_staged(dir, name, &stamp) {
        Ok(Some(Removed::Done)) => done("removed"),
        Ok(Some(Removed::Absent)) => done("absent"),
        Ok(None) => refused("source"),
        Err(_) => failed(EIO),
    }
}

fn run_stamp(args: &Args<'_>) -> u8 {
    let name = args[3];
    let written = args.get(4).is_some();
    if !plain_name(name) || record_name(name) || (written && args[4] != c"--written") {
        return USAGE;
    }
    let dir = match hold_directory(args, "from") {
        Ok(dir) => dir,
        Err(status) => return status,
    };
    if !proceed("ready") {
        return done("cancelled");
    }
    match named_stat(dir.as_fd(), name) {
        Ok(info) if written && info.kind() == S_IFREG && info.size == 0 => done("absent"),
        Ok(info) if info.kind() == S_IFREG && info.birth.nanos() != 0 => {
            say_token("stamp", &info);
            DONE
        }
        Ok(_) => refused("source"),
        Err(ENOENT) => done("absent"),
        Err(code) => failed(code),
    }
}

fn run_sweep(args: &Args<'_>) -> u8 {
    if options(&args[3..], &[KEEP_RECORDS]).is_none() {
        return USAGE;
    }
    let dir = match hold_directory(args, "from") {
        Ok(dir) => dir,
        Err(status) => return status,
    };
    let dir = dir.as_fd();
    if !proceed("ready") {
        return done("cancelled");
    }
    let mut entries = match duplicate(dir).and_then(Entries::open) {
        Ok(entries) => entries,
        Err(code) => return failed(code),
    };
    let mut removed = 0_u64;
    loop {
        let name = match entries.next() {
            Ok(Some(name)) => name,
            Ok(None) => return done(&format!("swept {removed}")),
            Err(code) => return failed(code),
        };
        if name == c"." || name == c".." || record_name(name) {
            continue;
        }
        let info = match named_stat(dir, name) {
            Ok(info) => info,
            Err(ENOENT) => continue,
            Err(code) => return failed(code),
        };
        if matches!(info.kind(), S_IFREG | S_IFLNK) {
            match remove_staged(dir, name, &info) {
                Ok(Some(Removed::Done)) => removed += 1,
                Ok(_) => (),
                Err(_) => return failed(EIO),
            }
        }
    }
}

fn dispatch(mode: &[u8], args: &Args<'_>) -> u8 {
    use recovery::{Record, Recovery, run_record, run_records, run_recovery};

    let count = args.len();
    match mode {
        b"--dir-rename" if count >= 8 => run_rename(args),
        b"--dir-copy" if count == 10 => copy::run(args),
        b"--dir-remove" if count >= 4 => run_remove(args),
        b"--dir-stamp" if count == 4 || count == 5 => run_stamp(args),
        b"--dir-sweep" if count >= 3 => run_sweep(args),
        b"--dir-list-records" if count == 3 => run_records(args),
        b"--dir-read" if count == 5 => run_record(args, Record::Read),
        b"--dir-write-record" if count == 5 => run_record(args, Record::Write),
        b"--dir-sweep-record" if count == 5 => run_record(args, Record::Sweep),
        b"--dir-remove-record" if count >= 4 => run_record(args, Record::Remove),
        b"--dir-remove-id" if count >= 4 => run_recovery(args, Recovery::Remove),
        b"--dir-restore" if count >= 5 => run_recovery(args, Recovery::Part),
        b"--dir-restore-target" if count >= 5 => run_recovery(args, Recovery::Target),
        _ => {
            let _ = writeln!(
                io::stderr().lock(),
                "usage: ave-dir-ops --dir-<mode> <arguments>"
            );
            USAGE
        }
    }
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next().unwrap_or_default();
    // Unix argv cannot contain NUL. Preserve every other byte, including invalid UTF-8.
    let args: Vec<_> = args
        .map(|arg| CString::new(arg.as_bytes()).expect("argv has no embedded NUL"))
        .collect();
    let args: Vec<_> = args.iter().map(CString::as_c_str).collect();
    dispatch(mode.as_bytes(), &args).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_grammar_preserves_unresolved_classes_and_unsigned_limits() {
        assert_eq!(
            Token::parse(c"18446744073709551615:2:birth:3").unwrap().dev,
            u64::MAX
        );
        assert_eq!(Token::parse(c"1:2:other:a:b").unwrap().birth, 0);
        for bad in [
            c"01:2:birth:3",
            c"1:2:birth:0",
            c"1:2:other:a b",
            c"1:2:Other:x",
            c"18446744073709551616:2:birth:3",
        ] {
            assert!(Token::parse(bad).is_none());
        }
    }

    #[test]
    fn names_are_single_byte_preserving_components() {
        assert!(plain_name(c"\xff"));
        assert!(!plain_name(c"../file"));
        assert!(!plain_name(c"."));
        assert!(hidden_name(c".11111111111111111111111111111111.removing"));
        assert!(record_name(
            c"11111111111111111111111111111111.cleanup.json"
        ));
    }

    #[test]
    fn options_refuse_unknown_duplicate_and_unvalued_operands() {
        assert!(options(&[c"--retire", c"--retire"], &[RETIRE]).is_none());
        assert!(options(&[c"--retire"], &[EXPECT]).is_none());
        assert!(options(&[c"--expect"], &[EXPECT]).is_none());
        assert_eq!(
            options(&[c"--expect", c"1:2:birth:3"], &[EXPECT]).unwrap()[EXPECT],
            Some(c"1:2:birth:3")
        );
    }
}
