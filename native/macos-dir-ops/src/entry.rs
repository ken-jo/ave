use super::*;

const FINGERPRINT_SPAN: usize = 64 * 1024;

pub fn fingerprint(fd: BorrowedFd<'_>) -> SysResult<(Stat, String)> {
    let info = stat(fd)?;
    if info.kind() != S_IFREG || info.size < 0 {
        return Err(EIO);
    }
    let span = (info.size as usize).min(FINGERPRINT_SPAN);
    let mut bytes = vec![0; span];
    read_at(fd, &mut bytes, 0)?;
    let head = hex(&sha256(&bytes));
    read_at(fd, &mut bytes, info.size - span as i64)?;
    let tail = hex(&sha256(&bytes));
    let after = stat(fd)?;
    if after.size != info.size
        || after.mtime.nanos() != info.mtime.nanos()
        || after.ctime.nanos() != info.ctime.nanos()
    {
        return Err(ESTALE);
    }
    Ok((
        info,
        format!("{}:{}:{head}:{tail}", info.size, info.mtime.nanos()),
    ))
}

pub fn fingerprint_matches(fd: BorrowedFd<'_>, expected: &[u8]) -> bool {
    fingerprint(fd).is_ok_and(|(_, found)| found.as_bytes() == expected)
}

pub fn same_stamp(first: &Stat, second: &Stat) -> bool {
    first.kind() == second.kind()
        && first.dev == second.dev
        && first.ino == second.ino
        && first.birth.nanos() != 0
        && first.birth.nanos() == second.birth.nanos()
}

pub fn names_entry(
    dir: BorrowedFd<'_>,
    name: &CStr,
    fd: BorrowedFd<'_>,
    allow_links: bool,
) -> bool {
    let Ok(held) = stat(fd) else { return false };
    (held.kind() == S_IFREG || (allow_links && held.kind() == S_IFLNK))
        && named_stat(dir, name).is_ok_and(|named| {
            named.kind() == held.kind()
                && named.dev == held.dev
                && named.ino == held.ino
                && (held.birth.sec != 0 || held.birth.nsec != 0)
                && named.birth.sec == held.birth.sec
                && named.birth.nsec == held.birth.nsec
        })
}

pub fn absent(dir: BorrowedFd<'_>, name: &CStr) -> bool {
    matches!(named_stat(dir, name), Err(ENOENT))
}

pub enum Observed<'a> {
    Held(BorrowedFd<'a>),
    Opened(OwnedFd),
}

impl AsFd for Observed<'_> {
    fn as_fd(&self) -> BorrowedFd<'_> {
        match self {
            Self::Held(fd) => *fd,
            Self::Opened(fd) => fd.as_fd(),
        }
    }
}

#[derive(Default)]
pub struct Left<'a> {
    pub details: Option<LeftDetails<'a>>,
}

pub struct LeftDetails<'a> {
    pub name: CString,
    pub own: Stat,
    pub verdict: &'static str,
    pub observed: Option<Observed<'a>>,
}

impl Left<'_> {
    pub fn report(&self, answer: &str, dir: BorrowedFd<'_>, part_left: bool) {
        let line = if answer.is_empty() {
            String::from("left")
        } else {
            format!("{answer} left")
        };
        let Some(details) = &self.details else {
            return say(&line);
        };
        let observed = details.observed.as_ref().and_then(|fd| {
            let fd = fd.as_fd();
            let (identity, content) = fingerprint(fd).ok()?;
            names_entry(dir, &details.name, fd, false)
                .then(|| format!("{}/{content}", token_text(&identity)))
        });
        let suffix = if part_left { " part-left" } else { "" };
        // Recovery operands can contain non-UTF-8 bytes.
        let mut output = io::stdout().lock();
        let _ = write!(output, "{line} ");
        let _ = output.write_all(details.name.to_bytes());
        let _ = writeln!(
            output,
            " {} {} {}{suffix}",
            token_text(&details.own),
            details.verdict,
            observed.as_deref().unwrap_or("-")
        );
        let _ = output.flush();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Removed {
    Absent,
    Done,
}

#[derive(Clone, Copy)]
pub enum Action<'a> {
    Remove,
    RetireHidden,
    Rename {
        dir: BorrowedFd<'a>,
        name: &'a CStr,
        restoring: bool,
    },
}

pub struct Change<'a> {
    pub action: Action<'a>,
    pub stamp: Option<&'a Stat>,
    pub fingerprint: Option<&'a [u8]>,
    pub allow_links: bool,
}

impl<'a> Change<'a> {
    pub fn retire() -> Self {
        Self {
            action: Action::Remove,
            stamp: None,
            fingerprint: None,
            allow_links: false,
        }
    }

    pub fn move_to(dir: BorrowedFd<'a>, name: &'a CStr, stamp: &'a Stat) -> Self {
        Self {
            action: Action::Rename {
                dir,
                name,
                restoring: false,
            },
            stamp: Some(stamp),
            ..Self::retire()
        }
    }

    pub fn restore(dir: BorrowedFd<'a>, name: &'a CStr, stamp: &'a Stat) -> Self {
        Self {
            action: Action::Rename {
                dir,
                name,
                restoring: true,
            },
            stamp: Some(stamp),
            ..Self::retire()
        }
    }
}

// One mutation protocol for rename, restore and removal. The caller keeps the original
// descriptor if it needs a post-operation receipt. Record retirement transfers ownership.
pub fn mutate<'fd>(
    dir: BorrowedFd<'_>,
    name: &CStr,
    fd: BorrowedFd<'fd>,
    change: Change<'_>,
    left: Option<&mut Left<'fd>>,
) -> SysResult<Removed> {
    mutate_inner(dir, name, Observed::Held(fd), change, left)
}

pub fn remove_record(
    dir: BorrowedFd<'_>,
    name: &CStr,
    fd: OwnedFd,
    change: Change<'_>,
) -> SysResult<Removed> {
    mutate_inner(dir, name, Observed::Opened(fd), change, None)
}

fn mutate_inner<'fd>(
    dir: BorrowedFd<'_>,
    name: &CStr,
    source: Observed<'fd>,
    change: Change<'_>,
    left: Option<&mut Left<'fd>>,
) -> SysResult<Removed> {
    let fd = source.as_fd();
    let held = stat(fd)?;
    let named = match named_stat(dir, name) {
        Ok(named) => named,
        Err(ENOENT) => return Ok(Removed::Absent),
        Err(code) => return Err(code),
    };
    if !(held.kind() == S_IFREG || (change.allow_links && held.kind() == S_IFLNK))
        || !same_stamp(&held, &named)
        || change.stamp.is_some_and(|stamp| !same_stamp(&held, stamp))
        || change
            .fingerprint
            .is_some_and(|expected| !fingerprint_matches(fd, expected))
    {
        return Err(ESTALE);
    }

    let aside;
    let (to, target) = match change.action {
        Action::Remove => {
            aside = fresh_hidden_name();
            (dir, aside.as_c_str())
        }
        Action::RetireHidden => (dir, name),
        Action::Rename { dir, name, .. } => (dir, name),
    };
    let renaming = matches!(change.action, Action::Rename { .. });
    let isolated = matches!(change.action, Action::RetireHidden);
    let (operation, original) = match source {
        Observed::Opened(fd) => (fd, None),
        Observed::Held(fd) => (duplicate(fd)?, Some(fd)),
    };
    let swap_commit = cfg!(feature = "swap-commit")
        && matches!(
            change.action,
            Action::Rename {
                restoring: false,
                ..
            }
        )
        && name.to_bytes().len() > 5
        && name.to_bytes().ends_with(b".part");
    if swap_commit {
        swap_fixture(dir, name, c"probe-written", b"replacement");
    }
    if !isolated {
        match rename_exclusive(dir, name, to, target) {
            Ok(()) => (),
            Err(ENOENT) => return Ok(Removed::Absent),
            Err(code) => return Err(code),
        }
    }

    let moved = named_stat(to, target).ok();
    let verified = moved.is_some_and(|moved| same_stamp(&held, &moved))
        && change
            .fingerprint
            .is_none_or(|expected| fingerprint_matches(operation.as_fd(), expected));
    if !verified
        && !isolated
        && let Some(moved) = moved
    {
        if let Ok(rollback) = open_entry(
            to,
            target,
            O_EVTONLY | O_SYMLINK | O_NOFOLLOW | O_CLOEXEC,
            0,
        ) {
            let pinned = stat(rollback.as_fd())
                .ok()
                .filter(|pinned| same_stamp(&moved, pinned));
            if pinned.is_some() && swap_commit && cfg!(feature = "swap-rollback") {
                swap_fixture(to, target, c"probe-displaced", b"another replacement");
            }
            let restored = pinned.is_some_and(|pinned| {
                named_stat(to, target).is_ok_and(|current| same_stamp(&pinned, &current))
                    && rename_exclusive(to, target, dir, name).is_ok()
                    && named_stat(dir, name).is_ok_and(|current| same_stamp(&pinned, &current))
            });
            drop(rollback);
            if restored {
                return Err(ESTALE);
            }
        }
    }
    if verified && !renaming {
        unlink(to, target);
    }
    if close_checked(operation).is_ok() && verified {
        if !renaming && absent(to, target) && (isolated || absent(dir, name)) {
            return Ok(Removed::Done);
        }
        if renaming && named_stat(to, target).is_ok_and(|named| same_stamp(&held, &named)) {
            return Ok(Removed::Done);
        }
    }
    if let Some(left) = left
        && !renaming
        && !isolated
    {
        let observed = if verified {
            original.map(Observed::Held)
        } else if change.fingerprint.is_none() {
            open_regular(dir, target).ok().map(Observed::Opened)
        } else {
            None
        };
        left.details = Some(LeftDetails {
            name: target.to_owned(),
            own: held,
            verdict: if verified {
                "remove-failed"
            } else {
                "mismatch"
            },
            observed,
        });
    }
    Err(if verified { EIO } else { ESTALE })
}
