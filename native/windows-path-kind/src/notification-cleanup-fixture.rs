#![cfg(windows)]
//! Test-only cleanup executable. It runs the production transaction over an
//! in-memory registry persisted to a lane-local state file, a synthetic process
//! owner source and shortcut records derived from synthetic file contents.
//! Locking and shortcut file operations use the real filesystem.

#[allow(dead_code)]
mod notification;

use std::cell::{Cell, RefCell};
use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;
use std::process::{Command, ExitCode};
use std::rc::Rc;
use std::time::{Duration, Instant};

use notification::events::Events;
use notification::memory::{Backing, Hook, Memory, MemoryPlatform, OpKind, Store};
use notification::paths::join;
use notification::registry::{View, REG_DWORD, REG_SZ};
use notification::{Checkpoint, ProcessOwner, ShortcutRecord};

const FOREIGN_CLSID: &str = "{11111111-2222-4333-8444-555555555555}";
const OTHER_USER_SID: &str = "S-1-5-21-1-2-3-4";

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

fn exercised(scenario: &str) {
    eprintln!("fixture exercised {scenario}");
}

/// Writes the pause signal (this process id) and waits for the test's answer.
fn wait_for_product_start() -> Result<String, String> {
    let signal = env("AVE_FIXTURE_SIGNAL");
    std::fs::write(&signal, std::process::id().to_string()).map_err(|error| error.to_string())?;
    let acknowledgement = format!("{signal}.ack");
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Ok(answer) = std::fs::read_to_string(&acknowledgement) {
            return Ok(answer);
        }
        if Instant::now() > deadline {
            return Err("fixture product start was not acknowledged".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Roles map to `CLSID\<fixture clsid>`, its `LocalServer32` and a foreign
/// subkey. Both views alias one shared copy, as on a 64-bit current-user hive.
struct Layout {
    root: String,
}

impl Layout {
    fn path(&self, role: &str) -> Option<String> {
        match role {
            "root" => Some(self.root.clone()),
            "server" => Some(format!("{}\\LocalServer32", self.root)),
            "foreign" => Some(format!("{}\\Foreign", self.root)),
            _ => None,
        }
    }

    fn role(&self, path: &str) -> &'static str {
        let path = path.to_lowercase();
        ["root", "server", "foreign"]
            .into_iter()
            .find(|role| self.path(role).is_some_and(|candidate| candidate.to_lowercase() == path))
            .unwrap_or("")
    }

    /// State lines: `<role>` for a present key, then
    /// `<role>\t<value name>\t<sz|dword>\t<text>` per value.
    fn parse(&self, text: &str) -> Result<Store, String> {
        let mut store = Store::default();
        store.add_key(Backing::Shared, &self.root);
        for line in text.lines().filter(|line| !line.is_empty()) {
            let fields: Vec<&str> = line.split('\t').collect();
            let path = self.path(fields[0]).ok_or_else(|| format!("unknown fixture role {}", fields[0]))?;
            match fields.as_slice() {
                [_] => store.add_key(Backing::Shared, &path),
                [_, name, "sz", text] => store.set(Backing::Shared, &path, name, REG_SZ, notification::memory::sz(text)),
                [_, name, "dword", text] => {
                    let value = text.parse().map_err(|_| "invalid fixture dword")?;
                    store.set(Backing::Shared, &path, name, REG_DWORD, notification::memory::dword(value));
                }
                _ => return Err(format!("invalid fixture registry line: {line}")),
            }
        }
        Ok(store)
    }

    fn format(&self, store: &Store) -> String {
        let mut text = String::new();
        for role in ["root", "server", "foreign"] {
            let Some(values) = store.keys.get(&(Backing::Shared, self.path(role).unwrap().to_lowercase())) else {
                continue;
            };
            text.push_str(role);
            text.push('\n');
            for value in values {
                let (kind, data) = match value.kind {
                    REG_DWORD if value.bytes.len() == 4 => {
                        ("dword", u32::from_le_bytes(value.bytes[..4].try_into().unwrap()).to_string())
                    }
                    _ => {
                        let units: Vec<u16> =
                            value.bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
                        let end = units.iter().position(|&unit| unit == 0).unwrap_or(units.len());
                        ("sz", String::from_utf16_lossy(&units[..end]))
                    }
                };
                text.push_str(&format!("{role}\t{}\t{kind}\t{data}\n", value.name));
            }
        }
        text
    }
}

fn save(layout: &Layout, store: &Store) {
    let _ = std::fs::write(env("AVE_FIXTURE_REGISTRY"), layout.format(store));
}

/// Runs a second cleanup while the first holds its lock and has parked the
/// shortcut, then records its exit status, output and the parked evidence.
fn run_overlapping_cleanup() -> Result<(), String> {
    let directory = env("AVE_FIXTURE_DIRECTORY");
    let parked: Vec<String> = notification::files::entries(&directory)?
        .into_iter()
        .filter(|path| notification::paths::is_quarantine_name(notification::paths::file_name(path), "Ave"))
        .collect();
    if parked.len() != 1 || std::path::Path::new(&join(&directory, "Ave.lnk")).exists() {
        return Err("fixture expected the legacy shortcut in quarantine".into());
    }
    let evidence = std::fs::read_to_string(&parked[0]).map_err(|error| error.to_string())?;
    let output = Command::new(std::env::current_exe().map_err(|error| error.to_string())?)
        .args(std::env::args_os().skip(1))
        .env("AVE_FIXTURE_SCENARIO", "")
        .output()
        .map_err(|error| error.to_string())?;
    let combined = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    let status = output.status.code().unwrap_or(-1);
    let json = format!(
        "{{\"status\":{status},\"evidence\":{},\"output\":{}}}",
        notification::events::json_string(&evidence),
        notification::events::json_string(&combined)
    );
    std::fs::write(env("AVE_FIXTURE_OVERLAP_RESULT"), json).map_err(|error| error.to_string())
}

fn shortcut_record(path: &str, clsid: &str) -> Result<ShortcutRecord, String> {
    let content = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    let toast_clsid = match content.as_str() {
        "fixture shortcut evidence" => clsid,
        "fixture product shortcut" => notification::PRODUCT_CLSID,
        "fixture foreign shortcut" => FOREIGN_CLSID,
        _ => return Err("unexpected shortcut fixture content".into()),
    };
    let mut directory = env("AVE_FIXTURE_DIRECTORY");
    if content == "fixture foreign shortcut" {
        directory = join(&directory, "elsewhere");
    }
    Ok(ShortcutRecord {
        target: join(&directory, "Ave.exe"),
        working_directory: directory,
        arguments: String::new(),
        description: "Ave".into(),
        app_user_model_id: "ai.example.toast".into(),
        toast_clsid: toast_clsid.to_string(),
    })
}

fn checkpoint(scenario: &str, point: Checkpoint, path: &str) -> Result<(), String> {
    match (scenario, point) {
        ("interrupt-after-move", Checkpoint::AfterShortcutMove) => {
            wait_for_product_start()?;
            Err("fixture was not stopped after the shortcut move".into())
        }
        ("change-shortcut-contents", Checkpoint::BeforeQuarantineDelete) => {
            std::fs::write(path, "fixture foreign shortcut").map_err(|error| error.to_string())?;
            exercised(scenario);
            Ok(())
        }
        ("replace-shortcut-file", Checkpoint::BeforeQuarantineDelete) => {
            std::fs::rename(path, format!("{path}.previous")).map_err(|error| error.to_string())?;
            std::fs::write(path, "fixture shortcut evidence").map_err(|error| error.to_string())?;
            exercised(scenario);
            Ok(())
        }
        _ => Ok(()),
    }
}

fn main() -> ExitCode {
    let scenario = env("AVE_FIXTURE_SCENARIO");
    let directory = env("AVE_FIXTURE_DIRECTORY");
    let clsid = env("AVE_FIXTURE_CLSID");
    // Launcher contract checks: the exact received arguments, and a result outside 0, 1 and 2.
    if scenario == "echo-arguments" {
        let received: Vec<String> = std::env::args().skip(1).map(|arg| notification::events::json_string(&arg)).collect();
        println!("[{}]", received.join(","));
        return ExitCode::SUCCESS;
    }
    if scenario == "unexpected-exit" {
        return ExitCode::from(3);
    }
    if scenario == "unrelated-lock" {
        // Another process holds a foreign lock file without sharing.
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(join(&directory, notification::files::LOCK_NAME));
        return match (lock, wait_for_product_start()) {
            (Ok(_held), Ok(answer)) => {
                print!("{answer}");
                ExitCode::SUCCESS
            }
            (Err(error), _) => {
                eprintln!("{error}");
                ExitCode::from(1)
            }
            (_, Err(error)) => {
                eprintln!("{error}");
                ExitCode::from(1)
            }
        };
    }

    let layout = Rc::new(Layout { root: format!("Software\\Classes\\CLSID\\{clsid}") });
    let initial = std::fs::read_to_string(env("AVE_FIXTURE_REGISTRY")).map_err(|error| error.to_string());
    let store = match initial.and_then(|text| layout.parse(&text)) {
        Ok(store) => store,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(1);
        }
    };
    let memory = Memory::new(store);
    install_registry_hooks(&memory, &layout, &scenario);

    let processes = match scenario.as_str() {
        "app-running" => notification::token::current_user_sid().map(|sid| vec![ProcessOwner { pid: 1234, owner: Some(sid) }]),
        "other-user-app" => Ok(vec![ProcessOwner { pid: 1234, owner: Some(OTHER_USER_SID.into()) }]),
        "owner-lookup-error" => Ok(vec![ProcessOwner { pid: 1234, owner: None }]),
        _ => Ok(Vec::new()),
    };
    let sid = match notification::token::current_user_sid() {
        Ok(sid) => sid,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(1);
        }
    };
    let record_clsid = clsid.clone();
    let checkpoint_scenario = scenario.clone();
    let mut platform = MemoryPlatform {
        registry: memory,
        app_data: directory.clone(),
        programs: directory,
        sid,
        processes,
        is_64bit_os: true,
        shortcuts: Box::new(move |path| shortcut_record(path, &record_clsid)),
        checkpoints: Some(Box::new(move |point, path| checkpoint(&checkpoint_scenario, point, path))),
    };

    let (mut out, mut err) = (std::io::stdout().lock(), std::io::stderr().lock());
    let mut events = Events::new(&mut out, &mut err);
    let code = match notification::parse_inputs(std::env::args_os().skip(1)) {
        Ok(inputs) => notification::transaction::run_cleanup(&mut platform, &inputs, &mut events),
        Err(message) => events.input_failure(&message),
    };
    drop(events);
    let _ = out.flush();
    ExitCode::from(code)
}

fn install_registry_hooks(memory: &Rc<RefCell<Memory>>, layout: &Rc<Layout>, scenario: &str) {
    let observer_layout = layout.clone();
    memory.borrow_mut().on_change(move |store| save(&observer_layout, store));

    let layout = layout.clone();
    let scenario = scenario.to_string();
    let deleted = Cell::new(false);
    let final_scans = Cell::new(0u32);
    let product_started = Cell::new(false);
    memory.borrow_mut().hook(move |op, store| {
        let role = layout.role(&op.path);
        // The final confirmation scan opens the root read-only in the 32-bit
        // view after cleanup has deleted a value.
        if op.kind == OpKind::Open && role == "root" && op.view == View::Registry32 && !op.writable && deleted.get() {
            final_scans.set(final_scans.get() + 1);
        }
        let final_view = op.view == View::Registry32 && !op.writable && final_scans.get() > 0;
        match op.kind {
            OpKind::Open => Hook::Continue,
            OpKind::Query => {
                if !op.with_data {
                    // A size probe precedes every data read; scenarios act on the probe.
                    if final_view && scenario == "final-read-error" {
                        exercised(&scenario);
                        return Hook::Fail("fixture denied the final scan read".into());
                    }
                    if final_view
                        && scenario == "product-start"
                        && role == "server"
                        && op.name.is_empty()
                        && final_scans.get() == 1
                        && !product_started.get()
                    {
                        // The last read of the last scan: only the cleanup lock
                        // can stop an Ave start here from provisioning.
                        product_started.set(true);
                        match wait_for_product_start() {
                            Ok(answer) if answer == "provisioned" => {
                                let root = layout.path("root").unwrap();
                                store.set(Backing::Shared, &root, "", REG_SZ, notification::memory::sz("Electron Notification Activator"));
                                save(&layout, store);
                            }
                            Ok(_) => {}
                            Err(error) => return Hook::Fail(error),
                        }
                    }
                    if scenario == "read-error" {
                        exercised(&scenario);
                        return Hook::Fail("fixture denied the value read".into());
                    }
                }
                Hook::Continue
            }
            OpKind::Delete => {
                if role == "root" && op.name == "CustomActivator" {
                    if scenario == "delete-noop" {
                        exercised(&scenario);
                        return Hook::Ignore;
                    }
                    if scenario == "delete-error" {
                        exercised(&scenario);
                        return Hook::Fail("fixture denied deleting CustomActivator".into());
                    }
                }
                deleted.set(true);
                if role != "server" || !matches!(scenario.as_str(), "foreign-replace" | "overlap") {
                    return Hook::Continue;
                }
                let server = layout.path("server").unwrap();
                if let Some(values) = store.values(View::Registry64, &server) {
                    values.retain(|value| !value.name.eq_ignore_ascii_case(&op.name));
                }
                save(&layout, store);
                if scenario == "foreign-replace" {
                    let root = layout.path("root").unwrap();
                    store.set(Backing::Shared, &root, "CustomActivator", REG_SZ, notification::memory::sz("foreign data"));
                    save(&layout, store);
                    exercised(&scenario);
                    return Hook::Ignore;
                }
                if let Err(error) = run_overlapping_cleanup() {
                    return Hook::Fail(error);
                }
                Hook::Fail("fixture stopped the first cleanup".into())
            }
        }
    });
}
