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
const REPAIR_BUDGET: Duration = Duration::from_secs(8);
const SCAN_BUDGET: Duration = Duration::from_secs(2);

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
            Mode::Repair => {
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
    Repair,
    Scan,
}

#[derive(Default)]
struct Counts {
    rewritten: u64,
    left: u64,
    unfinished: bool,
    stale: u64,
    stop: u32,
    writes: bool,
    paths: Vec<Vec<u16>>,
}

impl Counts {
    fn error(&mut self, mode: &Mode, error: Error, initial: bool) {
        if initial || !error.vanished() {
            match mode {
                Mode::Repair => self.left += 1,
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
        Mode::Repair => REPAIR_ACCESS,
        Mode::Scan => SCAN_ACCESS,
    };
    let options = HomeOpen {
        access,
        share: SHARE_ALL,
        disposition: OPEN,
        directory: false,
        no_reparse: false,
    };
    let Some(child) = creation.relative(
        &options,
        &frame.listing,
        name,
        false,
        "Directory permission handle could not be opened",
    )?
    else {
        return Ok(None);
    };
    let attributes = attributes(&child)?;
    if attributes & REPARSE != 0 {
        return Ok(None);
    }
    let directory = attributes & DIRECTORY != 0;
    let (_, raw) = read_descriptor(&child)?;
    let protected = raw.control & DACL_PROTECTED != 0;
    let owner = raw.owner.as_deref();
    let mut path = frame.prefix.clone();
    if !path.is_empty() {
        path.push(47);
    }
    path.extend_from_slice(name);

    let acl = match mode {
        Mode::Scan => {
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
        Mode::Repair => {
            let (next, current) = match raw.dacl {
                Dacl::Present(_) if protected => return Ok(None),
                Dacl::Present(acl) => (
                    reinherited(&acl, &frame.acl, directory, owner, user),
                    Some(acl),
                ),
                _ => (Some(inherited_acl(&frame.acl, directory, owner)), None),
            };
            if let Some(next) = next {
                let flags = if current.is_none() {
                    DACL_AUTO_INHERITED
                } else {
                    raw.control & DACL_AUTO_INHERITED
                };
                write_acl(&child, &next, flags, "Inheritance repair failed")?;
                let (_, after) = read_descriptor(&child)?;
                if !matches!(after.dacl, Dacl::Present(acl) if acl.aces == next.aces) {
                    return Err("Inheritance repair is unverified".into());
                }
                counts.rewritten += 1;
                next
            } else {
                current.expect("unchanged entries have a DACL")
            }
        }
    };

    if !directory {
        return Ok(None);
    }
    let listing = reopen(&child)?;
    Ok(Some(Frame::new(listing, Some(child), acl, path, mode, 0)?))
}

fn walk(
    home: &Handle,
    creation: &Creation,
    user: &[u8],
    mode: Mode,
    start: u32,
    now: impl Fn() -> SystemTime,
) -> Counts {
    let mut counts = Counts::default();
    let initial = || -> Result<_> {
        let listing = reopen(home)?;
        let (_, raw) = read_descriptor(&listing)?;
        let Dacl::Present(acl) = raw.dacl else {
            return Err("Home listing has no DACL".into());
        };
        Ok((listing, acl))
    };
    let (listing, acl) = match initial() {
        Ok(value) => value,
        Err(error) => {
            counts.error(&mode, error, true);
            return counts;
        }
    };
    let deadline = now()
        + match mode {
            Mode::Repair => REPAIR_BUDGET,
            Mode::Scan => SCAN_BUDGET,
        };
    let root = match Frame::new(listing, None, acl, vec![], &mode, start) {
        Ok(frame) => frame,
        Err(error) => {
            counts.error(&mode, error, false);
            return counts;
        }
    };
    let mut stack = vec![root];
    while let Some(frame) = stack.last_mut() {
        let Some(name) = frame.names.next() else {
            stack.pop();
            continue;
        };
        if now() > deadline {
            match mode {
                Mode::Repair => counts.unfinished = true,
                Mode::Scan => counts.stop = counts.stop.max(1),
            }
            // The parent also checks the deadline before its next sibling.
            stack.pop();
            continue;
        }
        match visit(frame, &name, creation, user, &mode, &mut counts) {
            Ok(Some(child)) => stack.push(child),
            Ok(None) => {}
            Err(error) => counts.error(&mode, error, false),
        }
    }
    counts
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
    let counts = walk(home, creation, user, Mode::Repair, 0, clock(step));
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
    let counts = walk(home, creation, user, Mode::Scan, start, clock(step));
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
