//! The private core calls the same handle-based transactions as the standalone
//! helper. No command dispatcher, fixture mode or foreign ABI is exposed.
#![cfg(windows)]

#[path = "../src/directory/mod.rs"]
#[allow(dead_code, unused_imports)]
mod directory;
#[cfg(test)]
#[path = "../src/faults.rs"]
#[allow(dead_code)]
mod faults;
#[path = "../src/home/mod.rs"]
#[allow(dead_code)]
mod home;
#[path = "../src/pin.rs"]
#[allow(dead_code)]
mod pin;
#[path = "../src/security.rs"]
#[allow(dead_code)]
mod security;
#[path = "../src/windows.rs"]
#[allow(dead_code)]
mod windows;

pub use home::boot::recover_configuration_marker;
pub use home::configuration::commit_configuration;
pub use home::replace::replace_configuration;
