//! The complete cleanup transaction, run under the cleanup lock it owns.
//! Exit 0: every attributable artifact is verified removed. Exit 2: the same,
//! with an unattributable quarantine entry left untouched. Exit 1: failure.

use super::events::{Events, Status};
use super::files::{acquire_lock, attributes, is_zero_byte_regular_file, CleanupLock, NON_REGULAR};
use super::paths::{directory_name, file_name, is_rooted, is_single_file_name, join, normalized, quarantine_name, same_path};
use super::registry::{is_product, read_registrations, remove_owned, confirm_absent};
use super::shortcut::{collect_quarantine, new_quarantine_id, owned_clsid, ownership_mismatches, Expected, FileIdentity, ShortcutFile};
use super::{Checkpoint, Inputs, Platform, PRODUCT_CLSID};

pub const MARKER_NAME: &str = ".ave-nsis-per-machine-v1";

/// State the failure branch needs. Inherited quarantine entries are never restored.
#[derive(Default)]
struct CleanupState {
    lock: Option<CleanupLock>,
    shortcut_path: String,
    quarantine_path: String,
    shortcut_moved: bool,
    parked: Option<(FileIdentity, [u8; 32])>,
    registry_delete_attempted: bool,
}

pub fn run_cleanup<P: Platform>(platform: &mut P, inputs: &Inputs, events: &mut Events) -> u8 {
    let mut state = CleanupState::default();
    let result = run(platform, inputs, events, &mut state);
    let code = match result {
        Ok(unattributed) => {
            if unattributed { 2 } else { 0 }
        }
        Err(message) => {
            recover_after_failure(&mut state, events);
            events.emit(Status::ContractFailed, "notification-artifacts", &message);
            events.failure(&message);
            1
        }
    };
    // Release the lock only after recovery and every event.
    drop(state.lock.take());
    code
}

/// Before any registry delete was attempted, a shortcut parked by this run
/// goes back to its original path if it is unchanged and the path is free.
fn recover_after_failure(state: &mut CleanupState, events: &mut Events) {
    if !state.shortcut_moved {
        return;
    }
    if state.registry_delete_attempted {
        events.emit(
            Status::ContractFailed,
            "shortcut-quarantine",
            &format!("kept the owned shortcut in quarantine for the next cleanup to resume: {}", state.quarantine_path),
        );
        return;
    }
    let restore = || -> Result<(), String> {
        let (identity, digest) = state.parked.ok_or("the parked shortcut identity is unavailable")?;
        let mut file = ShortcutFile::open(&state.quarantine_path, true)?;
        if !file.matches(identity, &digest)? {
            return Err("the quarantined shortcut changed before restoration".into());
        }
        file.rename_to(&state.shortcut_path)
    };
    match restore() {
        Ok(()) => events.emit(Status::ForeignPreserved, "shortcut", "restored the quarantined shortcut after cleanup failed"),
        Err(error) => events.emit(
            Status::ContractFailed,
            "shortcut-quarantine",
            &format!("could not restore the shortcut from quarantine at {}: {error}", state.quarantine_path),
        ),
    }
}

/// Validates the fixed installation contract and returns the normalized
/// executable and installation directory.
pub fn validate_installation(inputs: &Inputs) -> Result<(String, String), String> {
    if !is_rooted(&inputs.installed_executable) {
        return Err("InstalledExecutable must be an absolute path".into());
    }
    if !is_single_file_name(&inputs.shortcut_name) {
        return Err("ShortcutName must be one filename segment".into());
    }
    let executable = normalized(&inputs.installed_executable)?;
    let directory = normalized(&directory_name(&executable).ok_or("InstalledExecutable has no parent directory")?)?;
    let marker = join(&directory, MARKER_NAME);
    if !same_path(&inputs.install_marker, &marker) {
        return Err("InstallMarker must be the fixed NSIS marker under the install directory".into());
    }
    if !is_zero_byte_regular_file(&marker) {
        return Err(format!("the exact zero-byte regular NSIS marker contract is unavailable: {marker}"));
    }
    Ok((executable, directory))
}

/// `Assert-AveStopped`: any same-name process owned by this user, or whose
/// owner cannot be established, stops cleanup.
pub fn assert_stopped<P: Platform>(platform: &mut P, executable: &str, user_sid: &str) -> Result<(), String> {
    for process in platform.processes(file_name(executable))? {
        let Some(owner) = process.owner.filter(|sid| !sid.trim().is_empty()) else {
            return Err(format!("could not verify the owner of Ave process {}", process.pid));
        };
        if owner.eq_ignore_ascii_case(user_sid) {
            return Err(format!("Ave is still running for this user (process {})", process.pid));
        }
    }
    Ok(())
}

fn push_candidate(candidates: &mut Vec<String>, clsid: &str) {
    if !candidates.iter().any(|candidate| candidate.eq_ignore_ascii_case(clsid)) {
        candidates.push(clsid.to_string());
    }
}

fn run<P: Platform>(platform: &mut P, inputs: &Inputs, events: &mut Events, state: &mut CleanupState) -> Result<bool, String> {
    let (executable, directory) = validate_installation(inputs)?;

    // Take the per-user lock before the process check. A later Ave start exits
    // if its probe confirms the held lock. An inconclusive probe allows startup.
    let lock_directory = platform.app_data();
    if lock_directory.trim().is_empty() {
        return Err("the current user's roaming application data folder is unavailable".into());
    }
    state.lock = Some(acquire_lock(&lock_directory)?);
    let user_sid = platform.user_sid()?;
    assert_stopped(platform, &executable, &user_sid)?;

    let programs = platform.programs();
    if programs.trim().is_empty() {
        return Err("the current user's Programs known folder is unavailable".into());
    }
    state.shortcut_path = join(&programs, &format!("{}.lnk", inputs.shortcut_name));
    let shortcut_path = state.shortcut_path.clone();
    let expected = Expected {
        executable: executable.clone(),
        directory: directory.clone(),
        name: inputs.shortcut_name.clone(),
        app_user_model_id: inputs.app_user_model_id.clone(),
    };
    let mut candidates = vec![PRODUCT_CLSID.to_string()];
    let mut quarantined: Vec<(String, String)> = Vec::new();
    let mut unattributed = false;

    for entry in collect_quarantine(platform, &programs, &expected)? {
        let Some(clsid) = entry.clsid else {
            unattributed = true;
            events.emit(
                Status::ForeignPreserved,
                "shortcut-quarantine",
                &format!("left an unattributable quarantine entry untouched: {}", entry.path),
            );
            continue;
        };
        push_candidate(&mut candidates, &clsid);
        quarantined.push((entry.path, clsid));
    }

    match attributes(&shortcut_path)? {
        None => events.emit(
            Status::VerifiedAbsent,
            "shortcut",
            &format!("current-user Ave notification shortcut was already absent: {shortcut_path}"),
        ),
        Some(found) if found & NON_REGULAR != 0 => events.emit(
            Status::ForeignPreserved,
            "shortcut",
            &format!("preserved non-regular or reparse-point candidate: {shortcut_path}"),
        ),
        Some(_) => {
            let record = platform.shortcut_record(&shortcut_path)?;
            if !same_path(&record.target, &executable) {
                events.emit(Status::ForeignPreserved, "shortcut", &format!("preserved different-target shortcut: {shortcut_path}"));
            } else {
                let mismatches = ownership_mismatches(&record, &expected);
                if !mismatches.is_empty() {
                    events.emit(
                        Status::ForeignPreserved,
                        "shortcut",
                        &format!("preserved same-target partial-owned shortcut; mismatched fields: {}", mismatches.join(",")),
                    );
                } else {
                    // Quarantine the verified shortcut until registry cleanup finishes.
                    // It names the legacy CLSID, and a later cleanup resumes from it.
                    let clsid = park_shortcut(platform, &programs, &expected, &record.toast_clsid, state)?;
                    push_candidate(&mut candidates, &clsid);
                    quarantined.push((state.quarantine_path.clone(), clsid));
                }
            }
        }
    }

    for registration in read_registrations(platform, &candidates, &executable)? {
        if registration.slots.owned.none() {
            continue;
        }
        if remove_owned(
            platform,
            registration.view,
            &registration.clsid,
            &executable,
            is_product(&registration.clsid),
            &mut state.registry_delete_attempted,
        )? {
            events.emit(
                Status::Removed,
                "toast-registration",
                &format!(
                    "Removed owned current-user Ave toast registration values for {} ({}).",
                    registration.clsid,
                    registration.view.name()
                ),
            );
        }
    }

    verify_original_residue(platform, &shortcut_path, &expected, events)?;
    confirm_absent(platform, &candidates, &executable)?;
    events.emit(
        Status::VerifiedAbsent,
        "toast-registration",
        "no owned current-user Ave toast registration values remained at the final read under the cleanup lock",
    );

    for (path, clsid) in &quarantined {
        dispose_quarantine(platform, path, clsid, &expected)?;
        events.emit(Status::Removed, "shortcut", &format!("removed exact current-user Ave notification shortcut: {path}"));
    }
    // Everything attributable is verified removed; only reported entries remain.
    Ok(unattributed)
}

/// Verifies the held original, renames it by handle into quarantine and
/// rereads ownership there. Returns the verified CLSID.
fn park_shortcut<P: Platform>(platform: &mut P, programs: &str, expected: &Expected, record_clsid: &str, state: &mut CleanupState) -> Result<String, String> {
    let record_clsid = super::paths::parse_guid(record_clsid).map(|guid| super::paths::format_guid(&guid)).ok_or("invalid toast activator CLSID")?;
    let shortcut_path = state.shortcut_path.clone();
    state.quarantine_path = join(programs, &quarantine_name(&expected.name, &new_quarantine_id()?));
    let changed = || "the shortcut toast activator CLSID changed before atomic quarantine".to_string();

    let (identity, digest) = {
        let mut held = ShortcutFile::open(&shortcut_path, false)?;
        if owned_clsid(platform, &shortcut_path, expected)? != record_clsid {
            return Err(changed());
        }
        (held.identity(), held.digest()?)
    };
    state.parked = Some((identity, digest));
    {
        let mut mutation = ShortcutFile::open(&shortcut_path, true)?;
        if !mutation.matches(identity, &digest)? {
            return Err("the shortcut changed before quarantine".into());
        }
        mutation.rename_to(&state.quarantine_path)?;
        state.shortcut_moved = true;
    }
    platform.checkpoint(Checkpoint::AfterShortcutMove, &state.quarantine_path)?;
    let verified = owned_clsid(platform, &state.quarantine_path, expected)?;
    if verified != record_clsid {
        return Err(changed());
    }
    Ok(verified)
}

/// The final postcondition on the original path: an exact owned shortcut
/// fails cleanup; an inexact same-target one is preserved and reported.
fn verify_original_residue<P: Platform>(platform: &mut P, shortcut_path: &str, expected: &Expected, events: &mut Events) -> Result<(), String> {
    let Some(found) = attributes(shortcut_path)? else {
        return Ok(());
    };
    if found & NON_REGULAR != 0 {
        return Ok(());
    }
    let record = platform.shortcut_record(shortcut_path)?;
    if !same_path(&record.target, &expected.executable) {
        return Ok(());
    }
    let mismatches = ownership_mismatches(&record, expected);
    if mismatches.is_empty() {
        return Err("the exact owned shortcut survived the final cleanup postcondition".into());
    }
    events.emit(
        Status::ForeignPreserved,
        "shortcut",
        &format!(
            "preserved same-target partial-owned shortcut at final postcondition; mismatched fields: {}",
            mismatches.join(",")
        ),
    );
    Ok(())
}

/// Reverifies an attributable quarantine entry and deletes it by handle.
fn dispose_quarantine<P: Platform>(platform: &mut P, path: &str, clsid: &str, expected: &Expected) -> Result<(), String> {
    // Keep the shortcut stable while its shell properties are read by path.
    let (identity, digest) = {
        let mut held = ShortcutFile::open(path, false)?;
        if owned_clsid(platform, path, expected)? != clsid {
            return Err("the quarantined shortcut changed during cleanup".into());
        }
        (held.identity(), held.digest()?)
    };
    platform.checkpoint(Checkpoint::BeforeQuarantineDelete, path)?;
    {
        let mut file = ShortcutFile::open(path, true)?;
        if !file.matches(identity, &digest)? {
            return Err("the quarantined shortcut changed before deletion".into());
        }
        file.delete()?;
    }
    if attributes(path)?.is_some() {
        return Err("the quarantined owned shortcut survived cleanup".into());
    }
    Ok(())
}
