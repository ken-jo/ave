//! Toast activator registration ownership. Only three typed values under
//! `HKCU\Software\Classes\CLSID\{candidate}` are ever deleted; keys, other
//! values and subkeys stay.

use super::paths::same_path;
use super::{Platform, PRODUCT_CLSID};

pub const REG_SZ: u32 = 1;
pub const REG_DWORD: u32 = 4;
pub const ROOT_DEFAULT_VALUE: &str = "Electron Notification Activator";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum View {
    Registry64,
    Registry32,
}

impl View {
    pub fn name(self) -> &'static str {
        match self {
            View::Registry64 => "Registry64",
            View::Registry32 => "Registry32",
        }
    }

    /// `KEY_WOW64_64KEY` or `KEY_WOW64_32KEY`, requested on every open.
    pub fn access(self) -> u32 {
        match self {
            View::Registry64 => 0x100,
            View::Registry32 => 0x200,
        }
    }
}

pub fn views(is_64bit_os: bool) -> Vec<View> {
    if is_64bit_os { vec![View::Registry64, View::Registry32] } else { vec![View::Registry32] }
}

/// One open key handle. The adapters report a missing value as `Ok(None)`.
pub trait Key: Sized {
    fn open_subkey(&mut self, path: &str, writable: bool) -> Result<Option<Self>, String>;
    /// `RegQueryValueExW`: kind and size, filling `data` when supplied. A
    /// status other than success or `ERROR_FILE_NOT_FOUND` is an error.
    fn query(&mut self, name: &str, data: Option<&mut [u8]>) -> Result<Option<(u32, u32)>, String>;
    /// `RegDeleteValueW` on this handle. A value that is already gone succeeds.
    fn delete_value(&mut self, name: &str) -> Result<(), String>;
}

#[derive(Clone, Debug, PartialEq)]
pub enum Decoded {
    Text(String),
    Number(i32),
}

/// A present value: its exact kind, raw bytes and, for the expected kind only, its decoded value.
#[derive(Clone, Debug, PartialEq)]
pub struct Slot {
    pub kind: u32,
    pub bytes: Vec<u8>,
    pub value: Option<Decoded>,
}

fn label(name: &str) -> &str {
    if name.is_empty() { "(default)" } else { name }
}

pub fn has_value<K: Key>(key: &mut K, name: &str) -> Result<bool, String> {
    Ok(key.query(name, None)?.is_some())
}

/// `ToastRegistryKey.ReadSlot`: two reads that must agree on kind and size.
pub fn read_slot<K: Key>(key: &mut K, name: &str, expected: u32) -> Result<Option<Slot>, String> {
    let Some((kind, size)) = key.query(name, None)? else {
        return Ok(None);
    };
    // Leave room for a data read even if the value reported a size of zero.
    let mut data = vec![0u8; (size as usize).max(1)];
    let changed = || format!("Registry value changed during read: {name}");
    let Some((data_kind, data_size)) = key.query(name, Some(&mut data))? else {
        return Err(changed());
    };
    if data_kind != kind || data_size != size {
        return Err(changed());
    }
    data.truncate(size as usize);
    let value = if kind == expected { Some(decode(name, kind, &data)?) } else { None };
    Ok(Some(Slot { kind, bytes: data, value }))
}

fn decode(name: &str, kind: u32, data: &[u8]) -> Result<Decoded, String> {
    if kind == REG_DWORD && data.len() == 4 {
        return Ok(Decoded::Number(i32::from_le_bytes([data[0], data[1], data[2], data[3]])));
    }
    if kind == REG_SZ && data.len() % 2 == 0 {
        let mut units: Vec<u16> = data.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect();
        if units.last() == Some(&0) {
            units.pop();
        }
        return Ok(Decoded::Text(String::from_utf16_lossy(&units)));
    }
    Err(format!("Invalid data size for registry value: {name}"))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SlotName {
    RootDefault,
    CustomActivator,
    ServerDefault,
}

impl SlotName {
    fn name(self) -> &'static str {
        match self {
            SlotName::RootDefault => "RootDefault",
            SlotName::CustomActivator => "CustomActivator",
            SlotName::ServerDefault => "ServerDefault",
        }
    }
}

/// `Test-OwnedToastSlotValue`: the typed ownership predicate.
pub fn owned(slot: SlotName, value: Option<&Slot>, executable: &str) -> bool {
    let Some(value) = value else {
        return false;
    };
    match (slot, &value.value) {
        (SlotName::RootDefault, Some(Decoded::Text(text))) => text == ROOT_DEFAULT_VALUE,
        (SlotName::CustomActivator, Some(Decoded::Number(number))) => *number == 1,
        (SlotName::ServerDefault, Some(Decoded::Text(text))) => same_path(text, executable),
        _ => false,
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Owned {
    pub root_default: bool,
    pub custom_activator: bool,
    pub server_default: bool,
}

impl Owned {
    pub fn none(self) -> bool {
        !(self.root_default || self.custom_activator || self.server_default)
    }

    pub fn all(self) -> bool {
        self.root_default && self.custom_activator && self.server_default
    }
}

#[derive(Clone, Debug, Default)]
pub struct Slots {
    pub root_default: Option<Slot>,
    pub custom_activator: Option<Slot>,
    pub server_default: Option<Slot>,
    pub owned: Owned,
}

pub fn read_slots<K: Key>(root: Option<&mut K>, server: Option<&mut K>, executable: &str) -> Result<Slots, String> {
    let mut slots = Slots::default();
    if let Some(root) = root {
        slots.root_default = read_slot(root, "", REG_SZ)?;
        slots.custom_activator = read_slot(root, "CustomActivator", REG_DWORD)?;
    }
    if let Some(server) = server {
        slots.server_default = read_slot(server, "", REG_SZ)?;
    }
    slots.owned = Owned {
        root_default: owned(SlotName::RootDefault, slots.root_default.as_ref(), executable),
        custom_activator: owned(SlotName::CustomActivator, slots.custom_activator.as_ref(), executable),
        server_default: owned(SlotName::ServerDefault, slots.server_default.as_ref(), executable),
    };
    Ok(slots)
}

fn registration_path(clsid: &str) -> String {
    format!("Software\\Classes\\CLSID\\{clsid}")
}

#[derive(Clone, Debug)]
pub struct Registration {
    pub view: View,
    pub clsid: String,
    pub slots: Slots,
}

/// `Read-ToastRegistration`: read-only handles closed before returning.
pub fn read_registration<P: Platform>(platform: &mut P, view: View, clsid: &str, executable: &str) -> Result<Registration, String> {
    let mut root = platform.open_current_user(&registration_path(clsid), view, false)?;
    let mut server = match root.as_mut() {
        Some(root) => root.open_subkey("LocalServer32", false)?,
        None => None,
    };
    let slots = read_slots(root.as_mut(), server.as_mut(), executable)?;
    Ok(Registration { view, clsid: clsid.to_string(), slots })
}

/// `Read-ToastRegistrations`: every view, then every candidate, fully materialized.
pub fn read_registrations<P: Platform>(platform: &mut P, candidates: &[String], executable: &str) -> Result<Vec<Registration>, String> {
    let mut registrations = Vec::new();
    for view in views(platform.is_64bit_os()?) {
        for clsid in candidates {
            registrations.push(read_registration(platform, view, clsid, executable)?);
        }
    }
    Ok(registrations)
}

/// `Test-ToastSlotStillOwned`: rereads the slot through the mutation handle.
/// The attempt flag is set before the delete is issued.
fn still_owned<K: Key>(key: &mut K, name: &str, kind: u32, slot: SlotName, executable: &str, attempted: &mut bool) -> Result<bool, String> {
    let current = read_slot(key, name, kind)?;
    if current.is_none() {
        return Ok(false);
    }
    if !owned(slot, current.as_ref(), executable) {
        return Err(format!("the {} registration slot changed to a foreign value before deletion", slot.name()));
    }
    *attempted = true;
    Ok(true)
}

/// `Remove-OwnedToastRegistration`. Returns whether owned values were removed.
pub fn remove_owned<P: Platform>(
    platform: &mut P,
    view: View,
    clsid: &str,
    executable: &str,
    allow_partial: bool,
    attempted: &mut bool,
) -> Result<bool, String> {
    // Both registry views can expose the same key.
    let Some(mut root) = platform.open_current_user(&registration_path(clsid), view, true)? else {
        return Ok(false);
    };
    let mut server = root.open_subkey("LocalServer32", true)?;
    // Keep the keys so a concurrent writer's values cannot be removed by key deletion.
    let state = read_slots(Some(&mut root), server.as_mut(), executable)?;
    let owned = state.owned;
    if (!owned.server_default && state.server_default.is_some())
        || (!owned.custom_activator && state.custom_activator.is_some())
        || (!owned.root_default && state.root_default.is_some())
    {
        return Err(format!("Ave toast registration {clsid} ({}) contains a foreign value in a registration slot", view.name()));
    }
    if owned.none() {
        return Ok(false);
    }
    if !allow_partial && !owned.all() {
        return Err(format!("incomplete Ave toast registration {clsid} ({}) for the owned shortcut", view.name()));
    }
    if let Some(server) = server.as_mut()
        && still_owned(server, "", REG_SZ, SlotName::ServerDefault, executable, attempted)?
    {
        server.delete_value("")?;
    }
    if still_owned(&mut root, "CustomActivator", REG_DWORD, SlotName::CustomActivator, executable, attempted)? {
        root.delete_value("CustomActivator")?;
    }
    if still_owned(&mut root, "", REG_SZ, SlotName::RootDefault, executable, attempted)? {
        root.delete_value("")?;
    }
    let mut remaining = Vec::new();
    if let Some(server) = server.as_mut()
        && has_value(server, "")?
    {
        remaining.push("LocalServer32 (default)");
    }
    if has_value(&mut root, "CustomActivator")? {
        remaining.push("CustomActivator");
    }
    if has_value(&mut root, "")? {
        remaining.push("CLSID (default)");
    }
    if !remaining.is_empty() {
        return Err(format!(
            "Ave toast registration {clsid} ({}) retained values: {}",
            view.name(),
            remaining.join(", ")
        ));
    }
    Ok(true)
}

/// `Confirm-ToastRegistrationsAbsent`.
pub fn confirm_absent<P: Platform>(platform: &mut P, candidates: &[String], executable: &str) -> Result<(), String> {
    for registration in read_registrations(platform, candidates, executable)? {
        if !registration.slots.owned.none() {
            return Err(format!(
                "owned Ave toast registration values for {} ({}) survived cleanup",
                registration.clsid,
                registration.view.name()
            ));
        }
    }
    Ok(())
}

pub fn is_product(clsid: &str) -> bool {
    clsid.eq_ignore_ascii_case(PRODUCT_CLSID)
}

pub fn error_label(name: &str) -> &str {
    label(name)
}
