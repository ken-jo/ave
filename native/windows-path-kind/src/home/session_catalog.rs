//! Read candidate metadata in batches from the pinned directory. NTFS can
//! defer child updates until close. These hints don't authorize a read or
//! certify a child's current size, timestamp, links or security descriptor.
use super::{
    admission, configuration,
    handles::{Creation, visit_entries},
    identity::Identity,
    replace,
};
use crate::windows::*;

const DEVICE: u32 = 0x40;
const MAX_ROWS: usize = 20_000;

pub fn session_catalog(path: &[u16]) -> Option<Vec<(String, u64, i64)>> {
    let root = hex(path.iter().flat_map(|unit| unit.to_le_bytes()));
    if !configuration::bound_home(&root, path) {
        return None;
    }
    let user = Identity::current().ok()?;
    let chain = admission::pin_existing(path, &user).ok()?;
    let creation = Creation::new(&user.sid).ok()?;
    let sessions = replace::open_directory(&creation, chain.home(), "sessions", false).ok()?;
    let root_id = admission::identity_key(admission::identity(chain.home()).ok()?);
    let sessions_id = admission::identity_key(admission::identity(&sessions).ok()?);
    let verify = || {
        chain.verify().ok()?;
        replace::verify_sessions(chain.home(), &root_id, &sessions, &sessions_id, &user).ok()?;
        replace::stamp(&sessions).ok()
    };
    let stamp = verify()?;
    let mut rows = Vec::new();
    // Bound work even for a directory containing only sidecar files.
    let mut budget = MAX_ROWS * 5;
    visit_entries(&sessions, |leaf| {
        budget = budget
            .checked_sub(1)
            .ok_or("Session directory is too large")?;
        const SUFFIX: &[u16] = &[46, 106, 115, 111, 110, 108]; // .jsonl
        let Some(stem) = leaf.strip_suffix(SUFFIX) else {
            return Ok(());
        };
        let id = String::from_utf16(stem).map_err(|_| "Invalid session name")?;
        if rows.len() >= MAX_ROWS || !replace::valid_session_id(&id) {
            return Err("Invalid or oversized session catalog".into());
        }
        rows.push((id, 0, 0));
        Ok(())
    })
    .ok()?;
    if rows.len() < 1024 {
        refresh(&sessions, &mut rows)?;
    } else {
        // Each job borrows the same pinned handle. No work outlives this request.
        std::thread::scope(|scope| {
            let mut jobs = Vec::new();
            let width = rows.len().div_ceil(4);
            for chunk in rows.chunks_mut(width) {
                jobs.push(
                    std::thread::Builder::new()
                        .spawn_scoped(scope, || refresh(&sessions, chunk))
                        .ok()?,
                );
            }
            for job in jobs {
                job.join().ok()??;
            }
            Some(())
        })?;
    }
    (verify()? == stamp).then_some(rows)
}

fn refresh(directory: &Handle, rows: &mut [(String, u64, i64)]) -> Option<()> {
    // A directory record may lag an open writer even after a completed write.
    let mut leaf = Vec::with_capacity(64);
    for (id, size, modified) in rows {
        leaf.clear();
        leaf.extend(id.encode_utf16().chain(".jsonl".encode_utf16()));
        let info = child_attributes(directory, &leaf)?;
        *size = u64::try_from(info.end_of_file).ok()?;
        if info.attributes & (REPARSE | DIRECTORY | DEVICE) != 0 || *size >= 1 << 53 {
            return None;
        }
        *modified = unix_ms(info.write)?;
    }
    Some(())
}

// Match Node Stats.mtime.getTime(): combine seconds and fractional
// milliseconds as a double before rounding, including at half-ms ties.
fn unix_ms(filetime: i64) -> Option<i64> {
    let ticks = filetime.checked_sub(116_444_736_000_000_000)?;
    let ms = ((ticks / 10_000_000) as f64 * 1000.0 + (ticks % 10_000_000) as f64 / 10_000.0).round()
        as i64;
    (ms > 0).then_some(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_match_node_stats_across_rounding_boundaries() {
        // Node 24 on NTFS rounds 499,900 ns up at this epoch (f64).
        for (ticks, extra) in [(0, 0), (4998, 0), (4999, 1), (5000, 1), (9999, 1)] {
            assert_eq!(
                unix_ms(134_123_456_780_000_000 + ticks),
                Some(1_767_872_078_000 + extra)
            );
        }
        assert_eq!(unix_ms(i64::MIN), None);
        assert_eq!(unix_ms(116_444_736_000_000_000), None);
        assert_eq!(unix_ms(-1), None);
    }
}
