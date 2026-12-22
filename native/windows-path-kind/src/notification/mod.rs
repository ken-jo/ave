//! Current-user Windows notification artifact cleanup for a genuine uninstall.
//!
//! The transaction is generic over [`Platform`]. The production executable
//! supplies the real token, known-folder, process, shell and registry adapters.
//! The fixture executable and unit tests supply registry-free substitutes; file
//! locking and shortcut handle operations always use the real filesystem.

pub mod events;
pub mod files;
pub mod paths;
pub mod registry;
pub mod shortcut;
pub mod token;
pub mod transaction;
#[cfg(any(test, feature = "fixture"))]
pub mod memory;
#[cfg(test)]
pub(crate) mod tests;

use std::ffi::OsString;

pub use registry::{Key, View};

pub const PRODUCT_CLSID: &str = "{62FD3EFB-B3D2-4235-9402-6979F52C0286}";

/// The four installation inputs the uninstaller passes, in this order.
#[derive(Clone, Debug)]
pub struct Inputs {
    pub installed_executable: String,
    pub shortcut_name: String,
    pub app_user_model_id: String,
    pub install_marker: String,
}

pub fn parse_inputs(args: impl IntoIterator<Item = OsString>) -> Result<Inputs, String> {
    let values = args
        .into_iter()
        .map(|value| {
            value
                .into_string()
                .map_err(|_| "cleanup inputs must be valid Unicode".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let [installed_executable, shortcut_name, app_user_model_id, install_marker] =
        <[String; 4]>::try_from(values)
            .map_err(|_| "expected InstalledExecutable, ShortcutName, AppUserModelId and InstallMarker".to_string())?;
    for (name, value) in [
        ("InstalledExecutable", &installed_executable),
        ("ShortcutName", &shortcut_name),
        ("AppUserModelId", &app_user_model_id),
        ("InstallMarker", &install_marker),
    ] {
        if value.is_empty() {
            return Err(format!("{name} must not be empty"));
        }
    }
    Ok(Inputs { installed_executable, shortcut_name, app_user_model_id, install_marker })
}

/// The six shell fields that establish shortcut ownership.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ShortcutRecord {
    pub target: String,
    pub working_directory: String,
    pub arguments: String,
    pub description: String,
    pub app_user_model_id: String,
    pub toast_clsid: String,
}

/// One running process with the installed executable's image name. `owner` is
/// `None` when the owner SID could not be established.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProcessOwner {
    pub pid: u32,
    pub owner: Option<String>,
}

/// Named observation boundaries. Production ignores them; the fixture uses
/// them to interleave external changes deterministically.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Checkpoint {
    AfterShortcutMove,
    BeforeQuarantineDelete,
}

pub trait Platform {
    type Key: Key;

    fn user_sid(&mut self) -> Result<String, String>;
    /// The roaming application data folder, verified to exist. Empty when unavailable.
    fn app_data(&mut self) -> String;
    /// The Programs folder without existence verification. Empty when unavailable.
    fn programs(&mut self) -> String;
    fn processes(&mut self, image_name: &str) -> Result<Vec<ProcessOwner>, String>;
    fn shortcut_record(&mut self, path: &str) -> Result<ShortcutRecord, String>;
    fn is_64bit_os(&mut self) -> Result<bool, String>;
    /// Opens `HKCU\<path>` in one view. `None` when the key does not exist.
    fn open_current_user(
        &mut self,
        path: &str,
        view: View,
        writable: bool,
    ) -> Result<Option<Self::Key>, String>;
    fn checkpoint(&mut self, _point: Checkpoint, _path: &str) -> Result<(), String> {
        Ok(())
    }
}
