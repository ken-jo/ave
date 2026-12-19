//! Registry-free transaction matrix over the in-memory registry.

use std::sync::atomic::{AtomicUsize, Ordering};

use super::events::Events;
use super::files::LOCK_NAME;
use super::memory::{dword, read_record_file, record_text, sz, Backing, Hook, Memory, MemoryPlatform, OpKind, Store};
use super::paths::join;
use super::registry::{View, REG_DWORD, REG_SZ, ROOT_DEFAULT_VALUE};
use super::transaction::{run_cleanup, MARKER_NAME};
use super::{Checkpoint, Inputs, ProcessOwner, ShortcutRecord, PRODUCT_CLSID};

pub struct TempDir {
    pub path: String,
}

impl TempDir {
    pub fn new(label: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "ave-notification-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self { path: path.to_string_lossy().into_owned() }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

const LEGACY: &str = "{762333EB-F45E-4825-9E7A-61BBADC1AEE6}";
const SID: &str = "S-1-5-21-10-20-30-1001";

struct Case {
    dir: TempDir,
    executable: String,
    platform: MemoryPlatform,
}

fn root(clsid: &str) -> String {
    format!("Software\\Classes\\CLSID\\{clsid}")
}

fn server(clsid: &str) -> String {
    format!("{}\\LocalServer32", root(clsid))
}

/// A complete owned registration with foreign neighbours, shared by both views.
fn registration(store: &mut Store, backing: Backing, clsid: &str, executable: &str) {
    store.set(backing, &root(clsid), "", REG_SZ, sz(ROOT_DEFAULT_VALUE));
    store.set(backing, &root(clsid), "CustomActivator", REG_DWORD, dword(1));
    store.set(backing, &root(clsid), "ForeignValue", REG_SZ, sz("root data"));
    store.set(backing, &server(clsid), "", REG_SZ, sz(executable));
    store.set(backing, &server(clsid), "ForeignValue", REG_SZ, sz("server data"));
}

impl Case {
    fn new() -> Self {
        let dir = TempDir::new("case");
        let executable = join(&dir.path, "Ave.exe");
        std::fs::write(join(&dir.path, MARKER_NAME), b"").unwrap();
        let platform = MemoryPlatform {
            registry: Memory::new(Store::default()),
            app_data: dir.path.clone(),
            programs: dir.path.clone(),
            sid: SID.into(),
            processes: Ok(Vec::new()),
            is_64bit_os: true,
            shortcuts: Box::new(|path| read_record_file(path)),
            checkpoints: None,
        };
        Self { dir, executable, platform }
    }

    fn owned_record(&self, clsid: &str) -> ShortcutRecord {
        ShortcutRecord {
            target: self.executable.clone(),
            working_directory: self.dir.path.clone(),
            arguments: String::new(),
            description: "Ave".into(),
            app_user_model_id: "ai.example.toast".into(),
            toast_clsid: clsid.into(),
        }
    }

    fn shortcut(&self) -> String {
        join(&self.dir.path, "Ave.lnk")
    }

    fn write_shortcut(&self, path: &str, record: &ShortcutRecord) {
        std::fs::write(path, record_text(record)).unwrap();
    }

    fn store(&self) -> std::cell::RefMut<'_, Store> {
        std::cell::RefMut::map(self.platform.registry.borrow_mut(), |memory| &mut memory.store)
    }

    fn inputs(&self) -> Inputs {
        Inputs {
            installed_executable: self.executable.clone(),
            shortcut_name: "Ave".into(),
            app_user_model_id: "ai.example.toast".into(),
            install_marker: join(&self.dir.path, MARKER_NAME),
        }
    }

    fn run(&mut self) -> (u8, String, String) {
        let inputs = self.inputs();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let code = run_cleanup(&mut self.platform, &inputs, &mut Events::new(&mut out, &mut err));
        (code, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
    }

    fn lnk_files(&self) -> Vec<String> {
        let mut files: Vec<String> = std::fs::read_dir(&self.dir.path)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".lnk"))
            .collect();
        files.sort();
        files
    }

    fn quarantined(&self) -> Vec<String> {
        self.lnk_files().into_iter().filter(|name| name.starts_with(".Ave.ave-uninstall-")).collect()
    }

    fn value(&self, view: View, path: &str, name: &str) -> Option<Vec<u8>> {
        self.store().get(view, path, name).map(|value| value.bytes.clone())
    }
}

fn assert_success(result: &(u8, String, String), code: u8) {
    assert_eq!(result.0, code, "{}\n{}", result.1, result.2);
    assert!(result.1.contains("\"status\":\"verified-absent\",\"artifact\":\"toast-registration\""));
    assert!(!result.1.contains("\"artifact\":\"notification-artifacts\""));
}

fn assert_failure(result: &(u8, String, String), detail: &str) {
    assert_eq!(result.0, 1, "{}\n{}", result.1, result.2);
    assert!(result.2.contains(detail), "{}", result.2);
    assert!(result.2.starts_with("Ave current-user notification artifact cleanup failed: "));
    assert!(result.1.contains("\"status\":\"contract-failed\""));
    assert!(!result.1.contains("\"status\":\"verified-absent\",\"artifact\":\"toast-registration\""));
}

fn foreign_only(case: &Case, clsid: &str) {
    for view in [View::Registry64, View::Registry32] {
        assert_eq!(case.value(view, &root(clsid), ""), None);
        assert_eq!(case.value(view, &root(clsid), "CustomActivator"), None);
        assert_eq!(case.value(view, &server(clsid), ""), None);
        assert_eq!(case.value(view, &root(clsid), "ForeignValue"), Some(sz("root data")));
        assert_eq!(case.value(view, &server(clsid), "ForeignValue"), Some(sz("server data")));
    }
}

#[test]
fn removes_an_exact_legacy_registration_and_shortcut() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    let result = case.run();
    assert_success(&result, 0);
    foreign_only(&case, LEGACY);
    assert!(case.lnk_files().is_empty());
    assert!(result.1.contains("\"status\":\"removed\",\"artifact\":\"toast-registration\""));
    assert!(result.1.contains("\"status\":\"removed\",\"artifact\":\"shortcut\""));
    assert!(!std::path::Path::new(&join(&case.dir.path, LOCK_NAME)).exists());
}

#[test]
fn removes_owned_values_from_distinct_views() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::View64, PRODUCT_CLSID, &executable);
    registration(&mut case.store(), Backing::View32, PRODUCT_CLSID, &executable);
    let result = case.run();
    assert_success(&result, 0);
    foreign_only(&case, PRODUCT_CLSID);
    assert_eq!(result.1.matches("\"status\":\"removed\",\"artifact\":\"toast-registration\"").count(), 2);
}

#[test]
fn reads_only_the_32_bit_view_on_a_32_bit_os() {
    let mut case = Case::new();
    case.platform.is_64bit_os = false;
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, PRODUCT_CLSID, &executable);
    assert_success(&case.run(), 0);
    assert!(case.platform.registry.borrow().log.iter().all(|line| !line.contains("Registry64")));
}

#[test]
fn removes_a_lone_product_slot_without_a_shortcut() {
    for slot in ["", "CustomActivator"] {
        let mut case = Case::new();
        if slot.is_empty() {
            case.store().set(Backing::Shared, &root(PRODUCT_CLSID), "", REG_SZ, sz(ROOT_DEFAULT_VALUE));
        } else {
            case.store().set(Backing::Shared, &root(PRODUCT_CLSID), slot, REG_DWORD, dword(1));
        }
        assert_success(&case.run(), 0);
        assert_eq!(case.value(View::Registry64, &root(PRODUCT_CLSID), slot), None);
    }
}

#[test]
fn fails_closed_on_an_incomplete_legacy_registration() {
    let mut case = Case::new();
    case.store().set(Backing::Shared, &root(LEGACY), "CustomActivator", REG_DWORD, dword(1));
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    assert_failure(&case.run(), "incomplete Ave toast registration");
    assert_eq!(case.value(View::Registry64, &root(LEGACY), "CustomActivator"), Some(dword(1)));
    assert_eq!(case.lnk_files(), vec!["Ave.lnk"], "no delete was attempted, so the shortcut is restored");
}

#[test]
fn preserves_a_foreign_slot_value() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, PRODUCT_CLSID, &executable);
    case.store().set(Backing::Shared, &root(PRODUCT_CLSID), "CustomActivator", REG_SZ, sz("1"));
    assert_failure(&case.run(), "contains a foreign value in a registration slot");
    assert_eq!(case.value(View::Registry64, &server(PRODUCT_CLSID), ""), Some(sz(&executable)));
}

#[test]
fn keeps_the_shortcut_parked_after_a_failed_delete() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    case.platform.registry.borrow_mut().hook(|op, _| {
        if op.kind == OpKind::Delete && op.name == "CustomActivator" {
            Hook::Fail("denied deleting CustomActivator".into())
        } else {
            Hook::Continue
        }
    });
    let result = case.run();
    assert_failure(&result, "denied deleting CustomActivator");
    assert!(result.1.contains("kept the owned shortcut in quarantine for the next cleanup to resume"));
    assert_eq!(case.quarantined().len(), 1);
    assert_eq!(case.lnk_files().len(), 1);
    assert_eq!(case.value(View::Registry64, &server(LEGACY), ""), None);

    // The retry sees an incomplete legacy registration and keeps everything.
    case.platform.registry.borrow_mut().hook(|_, _| Hook::Continue);
    assert_failure(&case.run(), "incomplete Ave toast registration");
    assert_eq!(case.quarantined().len(), 1);
}

#[test]
fn fails_when_a_delete_silently_leaves_a_value() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    case.platform.registry.borrow_mut().hook(|op, _| {
        if op.kind == OpKind::Delete && op.name == "CustomActivator" { Hook::Ignore } else { Hook::Continue }
    });
    assert_failure(&case.run(), "CustomActivator");
    assert_eq!(case.quarantined().len(), 1);
}

#[test]
fn refuses_a_slot_replaced_by_a_foreign_value_before_deletion() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    let replaced = std::rc::Rc::new(std::cell::Cell::new(false));
    let flag = replaced.clone();
    case.platform.registry.borrow_mut().hook(move |op, store| {
        if op.kind == OpKind::Delete && op.path.ends_with("LocalServer32") && !flag.get() {
            flag.set(true);
            store.set(Backing::Shared, &root(LEGACY), "CustomActivator", REG_SZ, sz("foreign data"));
        }
        Hook::Continue
    });
    assert_failure(&case.run(), "the CustomActivator registration slot changed to a foreign value before deletion");
    assert!(replaced.get());
    assert_eq!(case.value(View::Registry64, &root(LEGACY), "CustomActivator"), Some(sz("foreign data")));
    assert_eq!(case.quarantined().len(), 1);
}

#[test]
fn rejects_a_value_that_changes_between_size_and_data_reads() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, PRODUCT_CLSID, &executable);
    case.platform.registry.borrow_mut().hook(|op, _| {
        if op.kind == OpKind::Query && op.with_data && op.name == "CustomActivator" {
            Hook::Report(REG_SZ, 4)
        } else {
            Hook::Continue
        }
    });
    assert_failure(&case.run(), "Registry value changed during read: CustomActivator");
}

#[test]
fn keeps_shortcut_evidence_when_the_final_read_fails() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    let deleted = std::rc::Rc::new(std::cell::Cell::new(false));
    let seen = deleted.clone();
    case.platform.registry.borrow_mut().hook(move |op, _| {
        if op.kind == OpKind::Delete {
            seen.set(true);
        }
        if op.kind == OpKind::Query && !op.writable && seen.get() {
            return Hook::Fail("denied the final scan read".into());
        }
        Hook::Continue
    });
    assert_failure(&case.run(), "denied the final scan read");
    assert_eq!(case.quarantined().len(), 1);
}

#[test]
fn fails_before_mutation_while_ave_runs_or_its_owner_is_unknown() {
    for (owner, detail) in [
        (Some(SID.to_string()), "Ave is still running for this user (process 1234)"),
        (Some("s-1-5-21-10-20-30-1001".into()), "Ave is still running for this user"),
        (None, "could not verify the owner of Ave process 1234"),
        (Some("  ".into()), "could not verify the owner of Ave process 1234"),
    ] {
        let mut case = Case::new();
        let executable = case.executable.clone();
        registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
        case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
        case.platform.processes = Ok(vec![ProcessOwner { pid: 1234, owner }]);
        assert_failure(&case.run(), detail);
        assert_eq!(case.lnk_files(), vec!["Ave.lnk"]);
        assert!(case.platform.registry.borrow().log.is_empty());
    }
}

#[test]
fn ignores_another_users_process() {
    let mut case = Case::new();
    case.platform.processes = Ok(vec![ProcessOwner { pid: 1234, owner: Some("S-1-5-21-1-2-3-4".into()) }]);
    assert_success(&case.run(), 0);
}

#[test]
fn refuses_an_occupied_lock_and_keeps_its_bytes() {
    let mut case = Case::new();
    let lock = join(&case.dir.path, LOCK_NAME);
    std::fs::write(&lock, [0x00, 0x41, 0xff, 0x0a]).unwrap();
    assert_failure(&case.run(), "the current user's Ave notification cleanup lock path is occupied");
    assert_eq!(std::fs::read(&lock).unwrap(), vec![0x00, 0x41, 0xff, 0x0a]);
}

#[test]
fn requires_the_exact_marker() {
    let mut case = Case::new();
    std::fs::write(join(&case.dir.path, MARKER_NAME), b"x").unwrap();
    assert_failure(&case.run(), "the exact zero-byte regular NSIS marker contract is unavailable");
    let mut case = Case::new();
    case.executable = "Ave.exe".into();
    assert_failure(&case.run(), "InstalledExecutable must be an absolute path");
}

#[test]
fn reports_missing_known_folders() {
    let mut case = Case::new();
    case.platform.app_data = String::new();
    assert_failure(&case.run(), "the current user's roaming application data folder is unavailable");
    let mut case = Case::new();
    case.platform.programs = " ".into();
    assert_failure(&case.run(), "the current user's Programs known folder is unavailable");
}

#[test]
fn preserves_inexact_and_foreign_shortcuts() {
    let mut case = Case::new();
    let mut partial = case.owned_record(PRODUCT_CLSID);
    partial.app_user_model_id = "other".into();
    case.write_shortcut(&case.shortcut(), &partial);
    let result = case.run();
    assert_success(&result, 0);
    assert!(result.1.contains("preserved same-target partial-owned shortcut at final postcondition; mismatched fields: appUserModelId"));
    assert_eq!(case.lnk_files(), vec!["Ave.lnk"]);

    let mut case = Case::new();
    let mut foreign = case.owned_record(PRODUCT_CLSID);
    foreign.target = join(&case.dir.path, "Other.exe");
    case.write_shortcut(&case.shortcut(), &foreign);
    assert!(case.run().1.contains("preserved different-target shortcut"));

    let mut case = Case::new();
    std::fs::create_dir(case.shortcut()).unwrap();
    assert!(case.run().1.contains("preserved non-regular or reparse-point candidate"));
}

#[test]
fn resumes_a_quarantined_shortcut_beside_a_reconstructed_original() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    let parked = join(&case.dir.path, &format!(".Ave.ave-uninstall-{}.lnk", "1".repeat(32)));
    case.write_shortcut(&parked, &case.owned_record(LEGACY));
    case.write_shortcut(&case.shortcut(), &case.owned_record(PRODUCT_CLSID));
    let result = case.run();
    assert_success(&result, 0);
    foreign_only(&case, LEGACY);
    assert!(case.lnk_files().is_empty());
}

#[test]
fn reports_unattributable_quarantine_entries_without_touching_them() {
    let mut case = Case::new();
    let directory = join(&case.dir.path, &format!(".Ave.ave-uninstall-{}.lnk", "a".repeat(32)));
    let unreadable = join(&case.dir.path, &format!(".Ave.ave-uninstall-{}.lnk", "B".repeat(32)));
    std::fs::create_dir(&directory).unwrap();
    std::fs::write(join(&directory, "kept.txt"), b"unrelated").unwrap();
    std::fs::write(&unreadable, b"not a shortcut").unwrap();
    let result = case.run();
    assert_success(&result, 2);
    assert_eq!(result.1.matches("\"status\":\"foreign-preserved\",\"artifact\":\"shortcut-quarantine\"").count(), 2);
    assert_eq!(std::fs::read(&unreadable).unwrap(), b"not a shortcut");
    assert_eq!(std::fs::read(join(&directory, "kept.txt")).unwrap(), b"unrelated");
}

#[test]
fn restores_a_parked_shortcut_when_cleanup_fails_before_any_delete() {
    let mut case = Case::new();
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    case.platform.checkpoints = Some(Box::new(|point, _| match point {
        Checkpoint::AfterShortcutMove => Err("stopped after parking".into()),
        _ => Ok(()),
    }));
    let result = case.run();
    assert_failure(&result, "stopped after parking");
    assert!(result.1.contains("restored the quarantined shortcut after cleanup failed"));
    assert_eq!(case.lnk_files(), vec!["Ave.lnk"]);
}

#[test]
fn keeps_the_parked_shortcut_when_the_original_path_is_occupied() {
    let mut case = Case::new();
    case.write_shortcut(&case.shortcut(), &case.owned_record(LEGACY));
    let original = case.shortcut();
    case.platform.checkpoints = Some(Box::new(move |point, _| match point {
        Checkpoint::AfterShortcutMove => {
            std::fs::write(&original, b"reconstructed").unwrap();
            Err("stopped after parking".into())
        }
        _ => Ok(()),
    }));
    let result = case.run();
    assert_failure(&result, "stopped after parking");
    assert!(result.1.contains("could not restore the shortcut from quarantine at"));
    assert_eq!(case.quarantined().len(), 1);
    assert_eq!(std::fs::read(case.shortcut()).unwrap(), b"reconstructed");
}

#[test]
fn keeps_a_quarantined_shortcut_that_changes_before_deletion() {
    for replace in [false, true] {
        let mut case = Case::new();
        let parked = join(&case.dir.path, &format!(".Ave.ave-uninstall-{}.lnk", "1".repeat(32)));
        case.write_shortcut(&parked, &case.owned_record(LEGACY));
        let record = record_text(&case.owned_record(LEGACY));
        case.platform.checkpoints = Some(Box::new(move |point, path| {
            if point == Checkpoint::BeforeQuarantineDelete {
                if replace {
                    std::fs::rename(path, format!("{path}.previous")).unwrap();
                    std::fs::write(path, &record).unwrap();
                } else {
                    std::fs::write(path, format!("{record}#")).unwrap();
                }
            }
            Ok(())
        }));
        let result = case.run();
        assert_eq!(result.0, 1);
        assert!(result.2.contains("the quarantined shortcut changed before deletion"), "{}", result.2);
        assert!(std::path::Path::new(&parked).exists());
        assert!(!result.1.contains("\"status\":\"removed\",\"artifact\":\"shortcut\""));
    }
}

#[test]
fn takes_candidates_only_from_verified_shortcuts() {
    let mut case = Case::new();
    let executable = case.executable.clone();
    registration(&mut case.store(), Backing::Shared, LEGACY, &executable);
    let mut partial = case.owned_record(LEGACY);
    partial.description = "Other".into();
    case.write_shortcut(&case.shortcut(), &partial);
    assert_success(&case.run(), 0);
    assert_eq!(case.value(View::Registry64, &root(LEGACY), "CustomActivator"), Some(dword(1)));
    assert!(case.platform.registry.borrow().log.iter().all(|line| !line.contains(LEGACY)));
}

#[test]
fn holds_identity_and_refuses_occupied_rename() {
    use super::shortcut::ShortcutFile;

    let dir = TempDir::new("shortcut");
    let (source, target) = (join(&dir.path, "a.lnk"), join(&dir.path, "b.lnk"));
    std::fs::write(&source, b"one").unwrap();
    std::fs::write(&target, b"two").unwrap();
    let mut first = ShortcutFile::open(&source, false).unwrap();
    let digest = first.digest().unwrap();
    assert!(std::fs::write(&source, b"changed").is_err(), "the held file denies writes");
    assert!(std::fs::remove_file(&source).is_err(), "the held file denies deletion");
    drop(first);
    let mut mutation = ShortcutFile::open(&source, true).unwrap();
    let identity = mutation.identity();
    assert!(mutation.matches(identity, &digest).unwrap());
    assert!(mutation.rename_to(&target).is_err());
    let moved = join(&dir.path, "c.lnk");
    mutation.rename_to(&moved).unwrap();
    drop(mutation);
    let mut replacement = ShortcutFile::open(&moved, true).unwrap();
    assert!(replacement.matches(identity, &digest).unwrap());
    replacement.delete().unwrap();
    drop(replacement);
    assert!(!std::path::Path::new(&moved).exists());
}
