//! Registry-free substitutes for the unit tests and the fixture executable.
//! The production executable never compiles this module.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

use super::registry::{Key, View};
use super::{Checkpoint, Platform, ProcessOwner, ShortcutRecord};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Backing {
    Shared,
    View64,
    View32,
}

impl Backing {
    fn for_view(view: View) -> Self {
        match view {
            View::Registry64 => Backing::View64,
            View::Registry32 => Backing::View32,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Value {
    pub name: String,
    pub kind: u32,
    pub bytes: Vec<u8>,
}

/// Keys by backing store and lowercase path. A `Shared` key is what both
/// views alias; a view-specific key hides it in that view.
#[derive(Clone, Debug, Default)]
pub struct Store {
    pub keys: BTreeMap<(Backing, String), Vec<Value>>,
}

impl Store {
    fn locate(&self, view: View, path: &str) -> Option<(Backing, String)> {
        let path = path.to_lowercase();
        [Backing::for_view(view), Backing::Shared]
            .into_iter()
            .map(|backing| (backing, path.clone()))
            .find(|key| self.keys.contains_key(key))
    }

    pub fn values(&mut self, view: View, path: &str) -> Option<&mut Vec<Value>> {
        let key = self.locate(view, path)?;
        self.keys.get_mut(&key)
    }

    pub fn set(&mut self, backing: Backing, path: &str, name: &str, kind: u32, bytes: Vec<u8>) {
        let values = self.keys.entry((backing, path.to_lowercase())).or_default();
        values.retain(|value| !value.name.eq_ignore_ascii_case(name));
        values.push(Value { name: name.to_string(), kind, bytes });
    }

    pub fn add_key(&mut self, backing: Backing, path: &str) {
        self.keys.entry((backing, path.to_lowercase())).or_default();
    }

    pub fn get(&self, view: View, path: &str, name: &str) -> Option<&Value> {
        let key = self.locate(view, path)?;
        self.keys[&key].iter().find(|value| value.name.eq_ignore_ascii_case(name))
    }
}

pub fn sz(text: &str) -> Vec<u8> {
    text.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect()
}

pub fn dword(value: u32) -> Vec<u8> {
    value.to_le_bytes().to_vec()
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpKind {
    Open,
    Query,
    Delete,
}

/// One adapter call, observed before it takes effect.
#[derive(Clone, Debug)]
pub struct Op {
    pub kind: OpKind,
    pub view: View,
    pub path: String,
    pub name: String,
    pub with_data: bool,
    pub writable: bool,
}

pub enum Hook {
    Continue,
    Fail(String),
    /// The value or key is reported missing for this call only.
    Missing,
    /// A delete reports success without removing anything.
    Ignore,
    /// The second read of a value reports this kind and size.
    Report(u32, u32),
}

type HookFn = Box<dyn FnMut(&Op, &mut Store) -> Hook>;

pub struct Memory {
    pub store: Store,
    pub log: Vec<String>,
    hook: Option<HookFn>,
    on_change: Option<Box<dyn FnMut(&Store)>>,
}

impl Memory {
    pub fn new(store: Store) -> Rc<RefCell<Self>> {
        Rc::new(RefCell::new(Self { store, log: Vec::new(), hook: None, on_change: None }))
    }

    pub fn hook(&mut self, hook: impl FnMut(&Op, &mut Store) -> Hook + 'static) {
        self.hook = Some(Box::new(hook));
    }

    pub fn on_change(&mut self, observer: impl FnMut(&Store) + 'static) {
        self.on_change = Some(Box::new(observer));
    }

    fn observe(&mut self, op: Op) -> Hook {
        self.log.push(format!(
            "{:?} {} {}{}{}",
            op.kind,
            op.view.name(),
            op.path,
            if op.name.is_empty() && op.kind == OpKind::Open { String::new() } else { format!(" [{}]", op.name) },
            if op.writable { " w" } else { "" }
        ));
        let before = self.store.keys.clone();
        let result = match self.hook.as_mut() {
            Some(hook) => hook(&op, &mut self.store),
            None => Hook::Continue,
        };
        if self.store.keys != before {
            self.changed();
        }
        result
    }

    fn changed(&mut self) {
        if let Some(observer) = self.on_change.as_mut() {
            observer(&self.store);
        }
    }
}

pub struct MemoryKey {
    memory: Rc<RefCell<Memory>>,
    view: View,
    path: String,
    writable: bool,
}

fn status(code: u32, operation: &str, name: &str) -> String {
    format!("Error {code} {operation} {}: {}", super::registry::error_label(name), super::files::os_error(code))
}

pub fn open(memory: &Rc<RefCell<Memory>>, view: View, path: &str, writable: bool) -> Result<Option<MemoryKey>, String> {
    let mut state = memory.borrow_mut();
    let op = Op { kind: OpKind::Open, view, path: path.to_string(), name: String::new(), with_data: false, writable };
    match state.observe(op) {
        Hook::Fail(message) => return Err(message),
        Hook::Missing => return Ok(None),
        _ => {}
    }
    if state.store.locate(view, path).is_none() {
        return Ok(None);
    }
    Ok(Some(MemoryKey { memory: memory.clone(), view, path: path.to_string(), writable }))
}

impl Key for MemoryKey {
    fn open_subkey(&mut self, path: &str, writable: bool) -> Result<Option<Self>, String> {
        open(&self.memory, self.view, &format!("{}\\{path}", self.path), writable)
    }

    fn query(&mut self, name: &str, data: Option<&mut [u8]>) -> Result<Option<(u32, u32)>, String> {
        let mut state = self.memory.borrow_mut();
        let op = Op {
            kind: OpKind::Query,
            view: self.view,
            path: self.path.clone(),
            name: name.to_string(),
            with_data: data.is_some(),
            writable: self.writable,
        };
        let reported = match state.observe(op) {
            Hook::Fail(message) => return Err(message),
            Hook::Missing => return Ok(None),
            Hook::Report(kind, size) => Some((kind, size)),
            _ => None,
        };
        let Some(value) = state.store.get(self.view, &self.path, name).cloned() else {
            return Ok(None);
        };
        let size = value.bytes.len() as u32;
        if let Some(buffer) = data {
            if buffer.len() < value.bytes.len() {
                return Err(status(234, "reading registry value", name));
            }
            buffer[..value.bytes.len()].copy_from_slice(&value.bytes);
        }
        Ok(Some(reported.unwrap_or((value.kind, size))))
    }

    fn delete_value(&mut self, name: &str) -> Result<(), String> {
        let mut state = self.memory.borrow_mut();
        let op = Op {
            kind: OpKind::Delete,
            view: self.view,
            path: self.path.clone(),
            name: name.to_string(),
            with_data: false,
            writable: self.writable,
        };
        match state.observe(op) {
            Hook::Fail(message) => return Err(message),
            Hook::Ignore => return Ok(()),
            _ => {}
        }
        if !self.writable {
            return Err(status(5, "deleting registry value", name));
        }
        let (view, path) = (self.view, self.path.clone());
        if let Some(values) = state.store.values(view, &path) {
            let before = values.len();
            values.retain(|value| !value.name.eq_ignore_ascii_case(name));
            if values.len() != before {
                state.changed();
            }
        }
        Ok(())
    }
}

type ShortcutFn = Box<dyn FnMut(&str) -> Result<ShortcutRecord, String>>;
type CheckpointFn = Box<dyn FnMut(Checkpoint, &str) -> Result<(), String>>;

/// A registry-free platform over lane-local directories.
pub struct MemoryPlatform {
    pub registry: Rc<RefCell<Memory>>,
    pub app_data: String,
    pub programs: String,
    pub sid: String,
    pub processes: Result<Vec<ProcessOwner>, String>,
    pub is_64bit_os: bool,
    pub shortcuts: ShortcutFn,
    pub checkpoints: Option<CheckpointFn>,
}

/// Shortcut fixture files hold their six shell fields as `name=value` lines.
pub fn read_record_file(path: &str) -> Result<ShortcutRecord, String> {
    let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    let mut record = ShortcutRecord::default();
    let mut seen = 0;
    for line in text.lines() {
        let Some((field, value)) = line.split_once('=') else {
            continue;
        };
        let slot = match field {
            "target" => &mut record.target,
            "workingDirectory" => &mut record.working_directory,
            "arguments" => &mut record.arguments,
            "description" => &mut record.description,
            "appUserModelId" => &mut record.app_user_model_id,
            "toastClsid" => &mut record.toast_clsid,
            _ => continue,
        };
        *slot = value.to_string();
        seen += 1;
    }
    if seen == 0 {
        return Err("could not read the shortcut property store".into());
    }
    Ok(record)
}

pub fn record_text(record: &ShortcutRecord) -> String {
    format!(
        "target={}\nworkingDirectory={}\narguments={}\ndescription={}\nappUserModelId={}\ntoastClsid={}\n",
        record.target, record.working_directory, record.arguments, record.description, record.app_user_model_id, record.toast_clsid
    )
}

impl Platform for MemoryPlatform {
    type Key = MemoryKey;

    fn user_sid(&mut self) -> Result<String, String> {
        Ok(self.sid.clone())
    }

    fn app_data(&mut self) -> String {
        self.app_data.clone()
    }

    fn programs(&mut self) -> String {
        self.programs.clone()
    }

    fn processes(&mut self, image_name: &str) -> Result<Vec<ProcessOwner>, String> {
        if !image_name.eq_ignore_ascii_case("Ave.exe") {
            return Err(format!("unexpected process lookup: {image_name}"));
        }
        self.processes.clone()
    }

    fn shortcut_record(&mut self, path: &str) -> Result<ShortcutRecord, String> {
        (self.shortcuts)(path)
    }

    fn is_64bit_os(&mut self) -> Result<bool, String> {
        Ok(self.is_64bit_os)
    }

    fn open_current_user(&mut self, path: &str, view: View, writable: bool) -> Result<Option<MemoryKey>, String> {
        open(&self.registry, view, path, writable)
    }

    fn checkpoint(&mut self, point: Checkpoint, path: &str) -> Result<(), String> {
        match self.checkpoints.as_mut() {
            Some(checkpoint) => checkpoint(point, path),
            None => Ok(()),
        }
    }
}

/// Line format shared with the script tests:
/// `<shared|64|32>\t<key path>[\t<value name>\t<kind>\t<hex bytes>]`.
pub fn parse_store(text: &str) -> Result<Store, String> {
    let mut store = Store::default();
    for line in text.lines().filter(|line| !line.trim().is_empty()) {
        let fields: Vec<&str> = line.split('\t').collect();
        let backing = match fields[0] {
            "shared" => Backing::Shared,
            "64" => Backing::View64,
            "32" => Backing::View32,
            other => return Err(format!("unknown registry backing {other}")),
        };
        match fields.as_slice() {
            [_, path] => store.add_key(backing, path),
            [_, path, name, kind, hex] => {
                let kind = kind.parse().map_err(|_| "invalid registry kind")?;
                let bytes = (0..hex.len() / 2)
                    .map(|index| u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| "invalid registry bytes")?;
                store.set(backing, path, name, kind, bytes);
            }
            _ => return Err(format!("invalid registry fixture line: {line}")),
        }
    }
    Ok(store)
}

pub fn format_store(store: &Store) -> String {
    let mut text = String::new();
    for ((backing, path), values) in &store.keys {
        let backing = match backing {
            Backing::Shared => "shared",
            Backing::View64 => "64",
            Backing::View32 => "32",
        };
        text.push_str(&format!("{backing}\t{path}\n"));
        for value in values {
            let hex: String = value.bytes.iter().map(|byte| format!("{byte:02x}")).collect();
            text.push_str(&format!("{backing}\t{path}\t{}\t{}\t{hex}\n", value.name, value.kind));
        }
    }
    text
}
