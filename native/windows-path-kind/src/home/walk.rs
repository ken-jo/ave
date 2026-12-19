use super::recovery::Fault;
use super::{descriptor::*, handles::*, inheritance::*};
use crate::windows::*;
use std::{
    cell::Cell,
    cmp::Ordering,
    time::{Duration, SystemTime},
};

const REPAIR_ACCESS: u32 = 0x00160080;
const SCAN_ACCESS: u32 = 0x00120080;
const REPAIR_BUDGET_MS: i32 = 8_000;
const SCAN_BUDGET_MS: i32 = 2_000;

pub(super) fn workspace(home: &Handle, creation: &Creation, user: &[u8]) -> Result<&'static str> {
    let options = HomeOpen {
        access: REPAIR_ACCESS,
        share: SHARE_ALL,
        disposition: OPEN,
        directory: true,
        no_reparse: true,
    };
    let handle = match creation.relative(
        &options,
        home,
        &ascii("workspace"),
        false,
        "Workspace could not be opened",
    ) {
        Ok(Some(handle)) => handle,
        Ok(None) => return Ok("absent"),
        Err(error)
            if matches!(
                error.status.map(|status| status as u32),
                Some(0xc000050b | 0xc0000103)
            ) =>
        {
            return Ok("left");
        }
        Err(_) => return Ok("unavailable"),
    };
    let (_, raw) = match read_descriptor(&handle) {
        Ok(value) => value,
        Err(error) if error.win32.is_some() => return Ok("unavailable"),
        Err(error) => return Err(error),
    };
    let Dacl::Present(acl) = raw.dacl else {
        return Ok("left");
    };
    if raw.owner.as_deref() != Some(user) || raw.control & DACL_PROTECTED != 0 {
        return Ok("left");
    }
    let (_, root) = match read_descriptor(home) {
        Ok(value) => value,
        Err(error) if error.win32.is_some() => return Ok("unavailable"),
        Err(error) => return Err(error),
    };
    let system = matches!(root.dacl, Dacl::Present(acl) if grants_system(&acl));
    if !stale_workspace(&acl, user, system) {
        return Ok("clean");
    }
    let replacement = workspace_acl(&acl, user, system);
    write_acl(
        &handle,
        &replacement,
        DACL_AUTO_INHERITED,
        "Inheritance reset failed: workspace",
    )?;
    let (_, current) = read_descriptor(&handle)?;
    if !matches!(current.dacl, Dacl::Present(acl) if !stale_workspace(&acl, user, system)) {
        return Err("Inheritance reset is unverified: workspace".into());
    }
    Ok("rewritten")
}

// The framework's legacy Array.Sort uses median-of-three quicksort. Equal
// names can move during partitioning, which affects the prefix under a deadline
// (particularly when the repair comparer ties all non-workspace entries).
fn directory_order<T: Clone>(names: &mut [T], compare: impl Fn(&T, &T) -> Ordering) {
    fn heap<T>(names: &mut [T], compare: &impl Fn(&T, &T) -> Ordering) {
        fn sift<T>(names: &mut [T], mut parent: usize, compare: &impl Fn(&T, &T) -> Ordering) {
            while parent < names.len() / 2 {
                let mut child = parent * 2 + 1;
                if child + 1 < names.len() && compare(&names[child], &names[child + 1]).is_lt() {
                    child += 1;
                }
                if !compare(&names[parent], &names[child]).is_lt() {
                    break;
                }
                names.swap(parent, child);
                parent = child;
            }
        }
        for parent in (0..names.len() / 2).rev() {
            sift(names, parent, compare);
        }
        for end in (1..names.len()).rev() {
            names.swap(0, end);
            sift(&mut names[..end], 0, compare);
        }
    }

    fn partition<T: Clone>(
        mut names: &mut [T],
        compare: &impl Fn(&T, &T) -> Ordering,
        mut depth: u32,
    ) {
        while names.len() > 1 {
            if depth == 0 {
                heap(names, compare);
                return;
            }
            let end = names.len() - 1;
            let middle = end / 2;
            for (left, right) in [(0, middle), (0, end), (middle, end)] {
                if compare(&names[left], &names[right]).is_gt() {
                    names.swap(left, right);
                }
            }
            let pivot = names[middle].clone();
            let (mut left, mut right) = (0, end as isize);
            loop {
                while compare(&names[left], &pivot).is_lt() {
                    left += 1;
                }
                while compare(&pivot, &names[right as usize]).is_lt() {
                    right -= 1;
                }
                if left as isize > right {
                    break;
                }
                if (left as isize) < right {
                    names.swap(left, right as usize);
                }
                left += 1;
                right -= 1;
                if left as isize > right {
                    break;
                }
            }
            let (before, rest) = names.split_at_mut((right + 1) as usize);
            let after = &mut rest[left - before.len()..];
            depth -= 1;
            if before.len() <= after.len() {
                partition(before, compare, depth);
                names = after;
            } else {
                partition(after, compare, depth);
                names = before;
            }
        }
    }

    partition(names, &compare, 32);
}

struct Frame {
    // Keep the entry handle as well as its listing reopen until the walk unwinds.
    _entry: Option<Handle>,
    listing: Handle,
    acl: RawAcl,
    prefix: Vec<u16>,
    names: std::vec::IntoIter<Vec<u16>>,
}

impl Frame {
    fn new(
        listing: Handle,
        entry: Option<Handle>,
        acl: RawAcl,
        prefix: Vec<u16>,
        mode: &Mode,
        start: u32,
    ) -> Result<Self> {
        let mut names = entries(&listing)?;
        match mode {
            Mode::Repair { .. } => {
                let workspace = ascii("workspace");
                directory_order(&mut names, |left, right| {
                    ordinal(left, &workspace)
                        .is_eq()
                        .cmp(&ordinal(right, &workspace).is_eq())
                });
            }
            Mode::Scan => {
                directory_order(&mut names, |left, right| ordinal(left, right));
                if !names.is_empty() {
                    let offset = start as usize % names.len();
                    names.rotate_left(offset);
                }
            }
        }
        Ok(Self {
            _entry: entry,
            listing,
            acl,
            prefix,
            names: names.into_iter(),
        })
    }
}

enum Mode {
    Repair { strip_foreign: bool, boot: bool },
    Scan,
}

#[derive(Default)]
pub(super) struct Counts {
    pub rewritten: u64,
    pub left: u64,
    pub unfinished: bool,
    pub stale: u64,
    pub stop: u32,
    pub writes: bool,
    pub paths: Vec<Vec<u16>>,
    pub denied: Vec<Vec<u16>>,
    pub failed: Vec<Vec<u16>>,
    pub stopped_at: Option<Vec<u16>>,
}

impl Counts {
    fn error(&mut self, mode: &Mode, error: Error, initial: bool, path: Vec<u16>) {
        if initial || !error.vanished() {
            match mode {
                Mode::Repair { .. } => {
                    self.left += 1;
                    let paths = if error.status == Some(0xc0000022_u32 as i32) {
                        &mut self.denied
                    } else {
                        &mut self.failed
                    };
                    if paths.len() < 12 {
                        paths.push(if path.is_empty() { ascii(".") } else { path });
                    }
                }
                Mode::Scan => self.stop = 2,
            }
        }
    }

    fn finding(&mut self, path: &[u16], severity: u32) {
        if severity > 0 {
            self.stale += 1;
            self.writes |= severity == 2;
            if self.paths.len() < 12 {
                self.paths.push(path.to_vec());
            }
        }
    }
}

fn visit(
    frame: &Frame,
    name: &[u16],
    creation: &Creation,
    user: &[u8],
    mode: &Mode,
    counts: &mut Counts,
) -> Result<Option<Frame>> {
    let access = match mode {
        Mode::Repair { .. } => REPAIR_ACCESS,
        Mode::Scan => SCAN_ACCESS,
    };
    let Some(child) = open_entry(&frame.listing, name, creation, access)? else {
        return Ok(None);
    };
    let attributes = attributes(&child)?;
    if attributes & REPARSE != 0 {
        return Ok(None);
    }
    let directory = attributes & DIRECTORY != 0;
    let path = relative_path(&frame.prefix, name);
    let acl = match mode {
        Mode::Scan => {
            let (_, raw) = read_descriptor(&child)?;
            let protected = raw.control & DACL_PROTECTED != 0;
            let owner = raw.owner.as_deref();
            let Dacl::Present(acl) = raw.dacl else {
                counts.finding(&path, 2);
                return Ok(None);
            };
            if protected {
                return Ok(None);
            }
            counts.finding(
                &path,
                stale_foreign(&acl, &frame.acl, directory, owner, user),
            );
            acl
        }
        Mode::Repair {
            strip_foreign,
            boot,
        } => {
            let (acl, protected, rewritten) = repair_entry(
                &child,
                Some(&frame.acl),
                directory,
                user,
                *strip_foreign,
                *boot,
            )?;
            counts.rewritten += u64::from(rewritten);
            if protected && !strip_foreign {
                return Ok(None);
            }
            let Some(acl) = acl else {
                return Ok(None);
            };
            acl
        }
    };

    if !directory {
        return Ok(None);
    }
    let listing = reopen(&child)?;
    Ok(Some(Frame::new(listing, Some(child), acl, path, mode, 0)?))
}

fn relative_path(prefix: &[u16], name: &[u16]) -> Vec<u16> {
    let mut path = prefix.to_vec();
    if !path.is_empty() {
        path.push(47);
    }
    path.extend_from_slice(name);
    path
}

fn open_entry(
    parent: &Handle,
    name: &[u16],
    creation: &Creation,
    access: u32,
) -> Result<Option<Handle>> {
    let options = HomeOpen {
        access,
        share: SHARE_ALL,
        disposition: OPEN,
        directory: false,
        no_reparse: false,
    };
    creation.relative(
        &options,
        parent,
        name,
        false,
        "Directory permission handle could not be opened",
    )
}

fn repair_entry(
    handle: &Handle,
    parent: Option<&RawAcl>,
    directory: bool,
    user: &[u8],
    strip_foreign: bool,
    boot: bool,
) -> Result<(Option<RawAcl>, bool, bool)> {
    let (_, raw) = read_descriptor(handle)?;
    let protected = raw.control & DACL_PROTECTED != 0;
    let owner = raw.owner.as_deref();
    let (next, current, flags) = match raw.dacl {
        Dacl::Present(acl) if protected && boot => return Ok((Some(acl), true, false)),
        Dacl::Present(acl) => (
            repair_acl(
                &acl,
                parent.filter(|_| !protected),
                directory,
                owner,
                user,
                strip_foreign,
            ),
            Some(acl),
            raw.control & (DACL_PROTECTED | DACL_AUTO_INHERITED),
        ),
        _ => (
            parent.map(|acl| inherited_acl(acl, directory, owner)),
            None,
            DACL_AUTO_INHERITED,
        ),
    };
    let Some(next) = next else {
        return Ok((current, protected, false));
    };
    write_acl(handle, &next, flags, "Inheritance repair failed")?;
    let (_, after) = read_descriptor(handle)?;
    if !matches!(after.dacl, Dacl::Present(acl) if acl.aces == next.aces) {
        return Err(Error::classified(
            Category::ReadBack,
            "Inheritance repair is unverified",
        ));
    }
    Ok((Some(next), flags & DACL_PROTECTED != 0, true))
}

struct Walk<'a> {
    creation: &'a Creation,
    user: &'a [u8],
    mode: Mode,
    budget_ms: i32,
}

impl Walk<'_> {
    fn below(
        &self,
        listing: Handle,
        acl: RawAcl,
        start: u32,
        now: impl Fn() -> SystemTime,
        counts: &mut Counts,
    ) {
        let began = now();
        let duration = Duration::from_millis(u64::from(self.budget_ms.unsigned_abs()));
        let deadline = if self.budget_ms < 0 {
            began - duration
        } else {
            began + duration
        };
        let root = match Frame::new(listing, None, acl, vec![], &self.mode, start) {
            Ok(frame) => frame,
            Err(error) => {
                counts.error(&self.mode, error, false, vec![]);
                return;
            }
        };
        let mut stack = vec![root];
        while let Some(frame) = stack.last_mut() {
            let Some(name) = frame.names.next() else {
                stack.pop();
                continue;
            };
            if now() > deadline {
                match self.mode {
                    Mode::Repair { .. } => {
                        counts.unfinished = true;
                        if counts.stopped_at.is_none() {
                            counts.stopped_at = Some(relative_path(&frame.prefix, &name));
                        }
                    }
                    Mode::Scan => counts.stop = counts.stop.max(1),
                }
                stack.pop();
                continue;
            }
            match visit(frame, &name, self.creation, self.user, &self.mode, counts) {
                Ok(Some(child)) => stack.push(child),
                Ok(None) => {}
                Err(error) => counts.error(
                    &self.mode,
                    error,
                    false,
                    relative_path(&frame.prefix, &name),
                ),
            }
        }
    }

    fn home(&self, home: &Handle, start: u32, now: impl Fn() -> SystemTime) -> Counts {
        let mut counts = Counts::default();
        let initial = || -> Result<_> {
            let listing = reopen(home)?;
            let (_, raw) = read_descriptor(&listing)?;
            Ok((listing, raw.dacl))
        };
        match initial() {
            Ok((listing, Dacl::Present(acl))) => self.below(listing, acl, start, now, &mut counts),
            Ok(_) => match self.mode {
                Mode::Repair { .. } => counts.left += 1,
                Mode::Scan => counts.stop = 2,
            },
            Err(error) => counts.error(&self.mode, error, true, vec![]),
        }
        counts
    }
}

pub(super) fn repair_item(
    home: &Handle,
    creation: &Creation,
    user: &[u8],
    segments: &[Vec<u16>],
    budget_ms: i32,
) -> Result<Counts> {
    if segments.is_empty() {
        return Err("Item path is invalid".into());
    }
    let (_, raw) = read_descriptor(home)?;
    let mut acl = match raw.dacl {
        Dacl::Present(acl) => Some(acl),
        _ => None,
    };
    let mut held = Vec::new();
    let mut counts = Counts::default();
    for (index, segment) in segments.iter().enumerate() {
        let parent = held.last().unwrap_or(home);
        let child =
            open_entry(parent, segment, creation, REPAIR_ACCESS)?.ok_or("Item does not exist")?;
        let attributes = attributes(&child)?;
        if attributes & REPARSE != 0 {
            return Err(Error::classified(
                Category::Reparse,
                "Item is a link or junction",
            ));
        }
        let directory = attributes & DIRECTORY != 0;
        let last = index + 1 == segments.len();
        if !last && !directory {
            return Err("Item path is invalid".into());
        }
        let (next, _, rewritten) =
            repair_entry(&child, acl.as_ref(), directory, user, true, false)?;
        counts.rewritten += u64::from(rewritten);
        acl = next;
        if last && directory {
            let listing = reopen(&child)?;
            if let Some(acl) = acl.take() {
                Walk {
                    creation,
                    user,
                    mode: Mode::Repair {
                        strip_foreign: true,
                        boot: false,
                    },
                    budget_ms,
                }
                .below(listing, acl, 0, SystemTime::now, &mut counts);
            }
        }
        held.push(child);
    }
    Ok(counts)
}

pub(super) fn repair_home(
    home: &Handle,
    creation: &Creation,
    user: &[u8],
    budget_ms: i32,
) -> Counts {
    Walk {
        creation,
        user,
        mode: Mode::Repair {
            strip_foreign: false,
            boot: false,
        },
        budget_ms,
    }
    .home(home, 0, SystemTime::now)
}

pub(super) fn scan_home(
    home: &Handle,
    creation: &Creation,
    user: &[u8],
    budget_ms: i32,
    start: u32,
) -> Counts {
    Walk {
        creation,
        user,
        mode: Mode::Scan,
        budget_ms,
    }
    .home(home, start, SystemTime::now)
}

fn clock(fixture_step: Option<Duration>) -> impl Fn() -> SystemTime {
    let elapsed = Cell::new(Duration::ZERO);
    move || match fixture_step {
        None => SystemTime::now(),
        Some(step) => {
            let previous = elapsed.get();
            elapsed.set(previous + step);
            SystemTime::UNIX_EPOCH + previous
        }
    }
}

pub(super) fn repair(home: &Handle, creation: &Creation, user: &[u8], fault: Fault) -> String {
    let step = (fault == Fault::RepairBudget).then_some(Duration::from_secs(1));
    let counts = Walk {
        creation,
        user,
        mode: Mode::Repair {
            strip_foreign: false,
            boot: true,
        },
        budget_ms: REPAIR_BUDGET_MS,
    }
    .home(home, 0, clock(step));
    format!(
        "{} {} {}",
        counts.rewritten,
        counts.left,
        u8::from(counts.unfinished)
    )
}

pub(super) fn stale(
    home: &Handle,
    creation: &Creation,
    user: &[u8],
    start: u32,
    fault: Fault,
) -> Vec<u16> {
    let step = (fault == Fault::StaleBudget).then_some(Duration::from_millis(500));
    let counts = Walk {
        creation,
        user,
        mode: Mode::Scan,
        budget_ms: SCAN_BUDGET_MS,
    }
    .home(home, start, clock(step));
    let mut text = ascii(&format!(
        "{} {} {}",
        counts.stale,
        counts.stop,
        u8::from(counts.writes)
    ));
    for path in counts.paths {
        text.push(124);
        text.extend(path);
    }
    text
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadline_prefix_uses_legacy_partition_order_for_equal_keys() {
        let mut entries: Vec<_> = (0..30).collect();
        directory_order(&mut entries, |left, right| {
            (*left == 29).cmp(&(*right == 29))
        });
        assert_eq!(&entries[..8], &[19, 20, 21, 18, 15, 16, 17, 26]);
        assert_eq!(entries.last(), Some(&29));
        let mut restored = entries;
        restored.sort_unstable();
        assert!(restored.into_iter().eq(0..30));
    }
}
