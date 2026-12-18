use super::*;

const MAX_RECORD_BYTES: usize = 8192;
const RESTORE_CHUNK: usize = 64 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Recovery {
    Remove,
    Part,
    Target,
}

struct RecoveryEvidence<'a> {
    token: Token,
    content: Option<&'a [u8]>,
}

fn recover_target(
    dir: BorrowedFd<'_>,
    hidden: &CStr,
    target: &CStr,
    evidence: RecoveryEvidence<'_>,
    retire: bool,
    writer: Option<Token>,
) -> u8 {
    let flags = (if evidence.content.is_none() {
        O_EVTONLY
    } else {
        O_RDONLY
    }) | O_NOFOLLOW
        | O_NONBLOCK
        | O_CLOEXEC;
    let published = if retire {
        None
    } else {
        match open_entry(dir, target, flags, 0) {
            Ok(fd) => Some(fd),
            Err(ENOENT) => None,
            Err(_) => return done("left"),
        }
    };
    let committed = retire
        || published.as_ref().is_some_and(|fd| {
            writer.is_some_and(|writer| writer.matches_fd(fd.as_fd()))
                && names_entry(dir, target, fd.as_fd(), false)
        });
    let fd = match open_entry(dir, hidden, flags, 0) {
        Ok(fd) => fd,
        Err(ENOENT) => {
            let restored = published.as_ref().is_some_and(|fd| {
                let fd = fd.as_fd();
                evidence.token.matches_fd(fd)
                    && evidence
                        .content
                        .is_none_or(|content| fingerprint_matches(fd, content))
                    && names_entry(dir, target, fd, false)
            });
            return done(if committed || restored {
                "resolved"
            } else {
                "left"
            });
        }
        Err(_) => return done("left"),
    };
    let fd = fd.as_fd();
    if !evidence.token.matches_fd(fd)
        || evidence
            .content
            .is_some_and(|content| !fingerprint_matches(fd, content))
        || !names_entry(dir, hidden, fd, false)
        || (!committed && published.is_some())
    {
        return done("left");
    }
    let Ok(stamp) = stat(fd) else {
        return done("left");
    };
    if stamp.dev as u64 != evidence.token.dev
        || stamp.ino != evidence.token.ino
        || stamp.birth.nanos() != evidence.token.birth
    {
        return done("left");
    }
    let mut change = if committed {
        Change {
            action: Action::RetireHidden,
            stamp: Some(&stamp),
            ..Change::retire()
        }
    } else {
        Change::restore(dir, target, &stamp)
    };
    change.fingerprint = evidence.content;
    done(
        if mutate(dir, hidden, fd, change, None) == Ok(Removed::Done) {
            "resolved"
        } else {
            "left"
        },
    )
}

enum Restore {
    Blocked,
    PartLeft,
    Verified,
}

fn copy_held_source(
    dir: BorrowedFd<'_>,
    source: BorrowedFd<'_>,
    part: &CStr,
    expected: &[u8],
) -> Restore {
    let Ok(info) = stat(source) else {
        return Restore::Blocked;
    };
    if info.kind() != S_IFREG {
        return Restore::Blocked;
    }
    let Ok(target) = open_entry(
        dir,
        part,
        O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
        info.mode & 0o777,
    ) else {
        return Restore::Blocked;
    };
    let mut bytes = vec![0; RESTORE_CHUNK];
    let copied = loop {
        match read_some(source, &mut bytes) {
            Ok(0) => break sync(target.as_fd()).is_ok(),
            Ok(count) => {
                if cfg!(feature = "fail-restored") {
                    let _ = write_all(target.as_fd(), &bytes[..1]);
                    break false;
                }
                if write_all(target.as_fd(), &bytes[..count]).is_err() {
                    break false;
                }
            }
            Err(_) => break false,
        }
    };
    if (cfg!(feature = "swap-restored") && copied) || cfg!(feature = "fail-restored") {
        swap_fixture(dir, part, c"probe-written", b"replacement");
    }
    let verified = copied
        && fingerprint_matches(source, expected)
        && names_entry(dir, part, target.as_fd(), false);
    if close_checked(target).is_ok() && verified {
        Restore::Verified
    } else {
        Restore::PartLeft
    }
}

pub fn run_recovery(args: &Args<'_>, mode: Recovery) -> u8 {
    let name = args[3];
    let target = if mode == Recovery::Remove {
        None
    } else {
        Some(args[4])
    };
    if !plain_name(name)
        || target.is_some_and(|target| !plain_name(target) || target == name)
        || (mode == Recovery::Target && !hidden_name(name))
    {
        return USAGE;
    }
    let allowed: &[usize] = if mode == Recovery::Target {
        &[EXPECT, CONTENT, WRITER, RENAMED_WRITER, RETIRE]
    } else {
        &[EXPECT, CONTENT]
    };
    let Some(values) = options(&args[if target.is_some() { 5 } else { 4 }..], allowed) else {
        return USAGE;
    };
    let Some(token) = values[EXPECT].and_then(Token::parse) else {
        return USAGE;
    };
    let content = values[CONTENT];
    let writer_arg = values[WRITER].or(values[RENAMED_WRITER]);
    let retire = values[RETIRE].is_some();
    if (values[WRITER].is_some() && values[RENAMED_WRITER].is_some())
        || (writer_arg.is_some() && retire)
        || (mode == Recovery::Part && content.is_none())
        || content.is_some_and(|value| !fingerprint_text(value))
    {
        return USAGE;
    }
    let writer = match writer_arg {
        Some(arg) => match Token::parse(arg) {
            Some(writer) if writer.dev == token.dev && writer.ino != token.ino => Some(writer),
            _ => return USAGE,
        },
        None => None,
    };
    let content = content.map(CStr::to_bytes);
    let dir = match hold_directory(args, "from") {
        Ok(dir) => dir,
        Err(status) => return status,
    };
    let dir = dir.as_fd();
    if !proceed("ready") {
        return done("cancelled");
    }
    if mode == Recovery::Target {
        return recover_target(
            dir,
            name,
            target.expect("target mode has an operand"),
            RecoveryEvidence { token, content },
            retire,
            writer,
        );
    }
    let fd = match open_regular(dir, name) {
        Ok(fd) => fd,
        Err(ENOENT) => return done("absent"),
        Err(_) => return done("left"),
    };
    let fd = fd.as_fd();
    if !token.matches_fd(fd) || content.is_some_and(|expected| !fingerprint_matches(fd, expected)) {
        return done("left");
    }
    let mut left = Left::default();
    if let (Some(part), Some(expected)) = (target, content) {
        match copy_held_source(dir, fd, part, expected) {
            Restore::Blocked => return done("left"),
            Restore::PartLeft => {
                let Ok(own) = stat(fd) else {
                    return done("left");
                };
                left.details = Some(LeftDetails {
                    name: name.to_owned(),
                    own,
                    verdict: "mismatch",
                    observed: Some(Observed::Held(fd)),
                });
                left.report("", dir, true);
                return DONE;
            }
            Restore::Verified => (),
        }
    }
    match mutate(
        dir,
        name,
        fd,
        Change {
            fingerprint: content,
            ..Change::retire()
        },
        Some(&mut left),
    ) {
        Ok(_) if target.is_some() => done("restored"),
        Ok(Removed::Done) => done("removed"),
        Ok(Removed::Absent) => done("absent"),
        Err(_) => {
            left.report("", dir, false);
            DONE
        }
    }
}

pub fn run_records(args: &Args<'_>) -> u8 {
    let dir = match hold_directory(args, "from") {
        Ok(dir) => dir,
        Err(status) => return status,
    };
    if !proceed("ready") {
        return done("cancelled");
    }
    let mut entries = match Entries::open(dir) {
        Ok(entries) => entries,
        Err(code) => return failed(code),
    };
    let mut outcome = String::from("records");
    loop {
        match entries.next() {
            Ok(Some(name)) if record_name(name) => {
                if outcome.len() + 47 > 1024 * 1024 {
                    return failed(EFBIG);
                }
                outcome.push(' ');
                outcome.push_str(name.to_str().expect("record names are ASCII"));
            }
            Ok(Some(_)) => (),
            Ok(None) => return done(&outcome),
            Err(code) => return failed(code),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Record {
    Read,
    Write,
    Remove,
    Sweep,
}

fn record_bytes(text: &[u8]) -> Option<Vec<u8>> {
    if text.len() > MAX_RECORD_BYTES * 2 || text.len() % 2 != 0 || !lowercase_hex(text, text.len())
    {
        return None;
    }
    fn digit(byte: u8) -> u8 {
        if byte.is_ascii_digit() {
            byte - b'0'
        } else {
            byte - b'a' + 10
        }
    }
    Some(
        text.chunks_exact(2)
            .map(|pair| 16 * digit(pair[0]) + digit(pair[1]))
            .collect(),
    )
}

fn write_record(dir: BorrowedFd<'_>, name: &CStr, body: &[u8]) -> SysResult<Stat> {
    let record = open_entry(
        dir,
        name,
        O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
        0o600,
    )?;
    write_all(record.as_fd(), body)?;
    sync(record.as_fd())?;
    let stamp = stat(record.as_fd()).map_err(|_| EIO)?;
    let mut observed = vec![0; body.len()];
    if stamp.size != body.len() as i64
        || read_at(record.as_fd(), &mut observed, 0).is_err()
        || observed != body
    {
        return Err(EIO);
    }
    close_checked(record)?;
    sync(dir)?;
    if !named_stat(dir, name).is_ok_and(|named| same_stamp(&stamp, &named)) {
        return Err(EIO);
    }
    Ok(stamp)
}

enum RecordInput<'a> {
    Limits(usize),
    Body(Vec<u8>),
    Remove {
        stamp: Token,
        length: usize,
        digest: &'a str,
    },
}

fn record_input<'a>(args: &Args<'a>, mode: Record) -> Option<RecordInput<'a>> {
    match mode {
        Record::Write => record_bytes(args[4].to_bytes()).map(RecordInput::Body),
        Record::Remove => {
            let values = options(&args[4..], &[EXPECT, LENGTH, DIGEST])?;
            let stamp = Token::parse(values[EXPECT]?)?;
            let length = decimal(values[LENGTH]?.to_bytes())?;
            let digest = values[DIGEST]?;
            if stamp.birth == 0
                || length > MAX_RECORD_BYTES as u64
                || !lowercase_hex(digest.to_bytes(), 64)
            {
                return None;
            }
            Some(RecordInput::Remove {
                stamp,
                length: length as usize,
                digest: digest.to_str().ok()?,
            })
        }
        _ => {
            let max = decimal(args[4].to_bytes())?;
            (1..=MAX_RECORD_BYTES as u64)
                .contains(&max)
                .then_some(RecordInput::Limits(max as usize))
        }
    }
}

fn record_fingerprint(info: &Stat, length: usize, digest: &str) -> String {
    format!("{length}:{}:{digest}:{digest}", info.mtime.nanos())
}

fn bounded_read(fd: BorrowedFd<'_>, max: usize) -> SysResult<Vec<u8>> {
    let mut bytes = vec![0; max + 1];
    let mut used = 0;
    while used <= max {
        let count = read_some(fd, &mut bytes[used..])?;
        if count == 0 {
            bytes.truncate(used);
            return Ok(bytes);
        }
        used += count;
    }
    Err(EFBIG)
}

pub fn run_record(args: &Args<'_>, mode: Record) -> u8 {
    let name = args[3];
    if !record_name(name) {
        return USAGE;
    }
    let Some(input) = record_input(args, mode) else {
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
    if let RecordInput::Body(body) = input {
        return match write_record(dir, name, &body) {
            Ok(info) => {
                say_token("written", &info);
                DONE
            }
            Err(code) => failed(code),
        };
    }
    let fd = match open_regular(dir, name) {
        Ok(fd) => fd,
        Err(ENOENT | ELOOP) => return done("absent"),
        Err(code) => return failed(code),
    };
    let info = match stat(fd.as_fd()) {
        Ok(info) => info,
        Err(code) => return failed(code),
    };
    if info.kind() != S_IFREG {
        return done("absent");
    }
    let expected = match input {
        RecordInput::Remove {
            stamp,
            length,
            digest,
        } => {
            if !stamp.matches(&info) {
                return done("kept");
            }
            record_fingerprint(&info, length, digest)
        }
        RecordInput::Limits(max) => {
            if info.size as u64 > max as u64 {
                return failed(EFBIG);
            }
            let bytes = match bounded_read(fd.as_fd(), max) {
                Ok(bytes) => bytes,
                Err(code) => return failed(code),
            };
            let encoded = hex(&bytes);
            if mode == Record::Read {
                return done(&format!("record {encoded}"));
            }
            if !names_entry(dir, name, fd.as_fd(), false) || info.size != bytes.len() as i64 {
                return done("absent");
            }
            let expected = record_fingerprint(&info, bytes.len(), &hex(&sha256(&bytes)));
            if !fingerprint_matches(fd.as_fd(), expected.as_bytes()) {
                return done("absent");
            }
            if !proceed(&format!("record {} {encoded}", token_text(&info)))
                || !names_entry(dir, name, fd.as_fd(), false)
                || !fingerprint_matches(fd.as_fd(), expected.as_bytes())
            {
                return done("kept");
            }
            expected
        }
        RecordInput::Body(_) => {
            unreachable!("record writes finished before opening an existing entry")
        }
    };
    let removed = remove_record(
        dir,
        name,
        fd,
        Change {
            stamp: Some(&info),
            fingerprint: Some(expected.as_bytes()),
            ..Change::retire()
        },
    );
    done(if removed == Ok(Removed::Done) {
        "removed"
    } else {
        "kept"
    })
}
