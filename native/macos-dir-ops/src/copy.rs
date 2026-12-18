use super::*;

const COPY_CHUNK: usize = 1024 * 1024;
const SYNC_INTERVAL: u64 = 16 * COPY_CHUNK as u64;

fn stopped(
    dir: BorrowedFd<'_>,
    part: &CStr,
    written: Option<BorrowedFd<'_>>,
    answer: &str,
    status: u8,
) -> u8 {
    let mut left = Left::default();
    if written.is_some_and(|fd| mutate(dir, part, fd, Change::retire(), Some(&mut left)).is_ok()) {
        say(if status == REFUSED {
            "refused target removed"
        } else {
            answer
        });
    } else {
        left.report(answer, dir, false);
    }
    status
}

fn abandon(
    dir: BorrowedFd<'_>,
    part: &CStr,
    written: Option<BorrowedFd<'_>>,
    failure: Option<i32>,
) -> u8 {
    match failure {
        None => stopped(dir, part, written, "cancelled", DONE),
        Some(code) => stopped(
            dir,
            part,
            written,
            &format!("failed {}", errno_name(code)),
            FAILED,
        ),
    }
}

fn replace_copy_name(
    dir: BorrowedFd<'_>,
    from: &CStr,
    to: &CStr,
    fd: BorrowedFd<'_>,
    stamp: &Stat,
    restoring: bool,
) -> SysResult<Removed> {
    if cfg!(feature = "copy-restore-failure")
        || (cfg!(feature = "copy-commit-failure") && !restoring)
    {
        return Err(EIO);
    }
    let change = if restoring {
        Change::restore(dir, to, stamp)
    } else {
        Change::move_to(dir, to, stamp)
    };
    mutate(dir, from, fd, change, None)
}

struct PreviousTarget<'a> {
    fd: OwnedFd,
    identity: Stat,
    aside: &'a CStr,
}

impl PreviousTarget<'_> {
    fn finish(&self, dir: BorrowedFd<'_>, target: &CStr, committed: bool) {
        let old = self.fd.as_fd();
        if names_entry(dir, self.aside, old, false) {
            let result = if committed {
                mutate(
                    dir,
                    self.aside,
                    old,
                    Change {
                        action: Action::RetireHidden,
                        stamp: Some(&self.identity),
                        ..Change::retire()
                    },
                    None,
                )
            } else {
                replace_copy_name(dir, self.aside, target, old, &self.identity, true)
            };
            if result == Ok(Removed::Done) {
                say(if committed {
                    "target-retired"
                } else {
                    "target-restored"
                });
                return;
            }
        }
        Left {
            details: Some(LeftDetails {
                name: self.aside.to_owned(),
                own: self.identity,
                observed: Some(Observed::Held(old)),
                verdict: if committed {
                    "remove-failed"
                } else {
                    "mismatch"
                },
            }),
        }
        .report("target-left", dir, false);
    }
}

// None means stdin became readable during the copy. The caller closes the writer
// before removing the owned partial entry in either the cancellation or I/O-error path.
fn stream(source: BorrowedFd<'_>, copy: BorrowedFd<'_>) -> SysResult<Option<Stat>> {
    let mut buffer = Vec::new();
    buffer.try_reserve_exact(COPY_CHUNK).map_err(|_| ENOMEM)?;
    buffer.resize(COPY_CHUNK, 0);
    let mut copied = 0_u64;
    let mut unsynced = 0;
    loop {
        if input_pending() {
            return Ok(None);
        }
        let count = match read_once(source, &mut buffer) {
            Ok(count) => count,
            Err(EINTR) => continue,
            Err(code) => return Err(code),
        };
        if count == 0 {
            break;
        }
        write_all(copy, &buffer[..count])?;
        copied += count as u64;
        unsynced += count as u64;
        if unsynced >= SYNC_INTERVAL {
            sync(copy)?;
            unsynced = 0;
        }
        say(&format!("progress {copied}"));
    }
    drop(buffer);
    sync(copy)?;
    stat(copy).map(Some)
}

pub fn run(args: &Args<'_>) -> u8 {
    let (name, target, part, hidden) = (args[3], args[7], args[8], args[9]);
    if !plain_name(name)
        || !plain_name(target)
        || !plain_name(part)
        || !hidden_name(hidden)
        || part == target
        || hidden == target
        || hidden == part
    {
        return USAGE;
    }
    let (from, to) = match hold_pair(args) {
        Ok(pair) => pair,
        Err(status) => return status,
    };
    let (from, to) = (from.as_fd(), to.as_fd());
    // Query volume support before opening either entry or writing anything.
    match volume_supported(to) {
        Some(true) => (),
        Some(false) => return refused("volume"),
        None => return refused("volume-unknown"),
    }
    let source = match open_regular(from, name) {
        Ok(fd) => fd,
        Err(ENOENT | ELOOP) => return refused("source"),
        Err(code) => return failed(code),
    };
    let source = source.as_fd();
    let info = match stat(source) {
        Ok(info) => info,
        Err(code) => return failed(code),
    };
    if info.kind() != S_IFREG {
        return refused("source");
    }
    let old = match open_regular(to, target) {
        Err(EACCES | EPERM) => open_entry(
            to,
            target,
            O_EVTONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
            0,
        ),
        result => result,
    };
    let Ok(directory) = stat(to) else {
        return refused("to");
    };
    let old = match old {
        Ok(fd) => {
            let Ok(identity) = stat(fd.as_fd()) else {
                return refused("target");
            };
            if identity.kind() != S_IFREG || identity.dev != directory.dev {
                return refused("target");
            }
            say_token("target-id", &identity);
            Some(PreviousTarget {
                fd,
                identity,
                aside: hidden,
            })
        }
        Err(ENOENT) => None,
        Err(ELOOP) => return refused("target"),
        Err(code) => return failed(code),
    };
    if !proceed("ready") {
        return done("cancelled");
    }
    let copy = match open_entry(
        to,
        part,
        O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
        info.mode & 0o777,
    ) {
        Ok(fd) => fd,
        Err(code) => return failed(code),
    };
    let written = match duplicate(copy.as_fd()) {
        Ok(fd) => fd,
        Err(code) => {
            drop(copy);
            return abandon(to, part, None, Some(code));
        }
    };
    let written = written.as_fd();
    let identity = match stat(written) {
        Ok(info) => info,
        Err(code) => {
            drop(copy);
            return abandon(to, part, None, Some(code));
        }
    };
    if identity.birth.nanos() == 0
        || identity.dev != directory.dev
        || old
            .as_ref()
            .is_some_and(|old| old.identity.ino == identity.ino)
    {
        drop(copy);
        return abandon(to, part, None, Some(ENOTSUP));
    }
    say_token("writing", &identity);
    let streamed = stream(source, copy.as_fd());
    let closed = close_checked(copy);
    let final_stamp = match streamed {
        Ok(Some(info)) => match closed {
            Ok(()) => info,
            Err(code) => return abandon(to, part, Some(written), Some(code)),
        },
        Ok(None) => return abandon(to, part, Some(written), None),
        Err(code) => return abandon(to, part, Some(written), Some(code)),
    };
    if final_stamp.birth.nanos() == 0
        || final_stamp.dev != identity.dev
        || old
            .as_ref()
            .is_some_and(|old| old.identity.ino == final_stamp.ino)
    {
        return abandon(to, part, Some(written), Some(EIO));
    }
    if old.is_some() {
        say_token("copy-id", &final_stamp);
    }
    if !proceed("copied") {
        return abandon(to, part, Some(written), None);
    }
    if !names_entry(to, part, written, false) {
        return refused(if absent(to, part) {
            "target removed"
        } else {
            "target left"
        });
    }
    if let Some(old) = &old {
        let fd = old.fd.as_fd();
        if mutate(
            to,
            target,
            fd,
            Change::move_to(to, old.aside, &old.identity),
            None,
        ) != Ok(Removed::Done)
        {
            return stopped(to, part, Some(written), "refused target", REFUSED);
        }
        if !names_entry(to, old.aside, fd, false) {
            old.finish(to, target, false);
            return stopped(to, part, Some(written), "refused target", REFUSED);
        }
        if cfg!(feature = "copy-occupied") {
            create_fixture(to, target, b"competing bytes");
        }
    }
    let publish = if old.is_some() {
        replace_copy_name(to, part, target, written, &final_stamp, false)
    } else {
        mutate(
            to,
            part,
            written,
            Change::move_to(to, target, &final_stamp),
            None,
        )
    };
    if publish != Ok(Removed::Done) {
        let code = publish.err().unwrap_or(ENOENT);
        if let Some(old) = &old {
            old.finish(to, target, false);
        }
        if matches!(code, EEXIST | ENOTSUP | EINVAL | ESTALE) {
            return stopped(to, part, Some(written), "refused target", REFUSED);
        }
        return abandon(to, part, Some(written), Some(code));
    }
    // Report the published identity from the writing descriptor before retiring the old target.
    let published = stat(written);
    if let Ok(info) = &published {
        say_token("published", info);
    }
    if let Some(old) = &old {
        old.finish(to, target, true);
    }
    match published {
        Ok(_) => done("committed"),
        Err(code) => failed(code),
    }
}
