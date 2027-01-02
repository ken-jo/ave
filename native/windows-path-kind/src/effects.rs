//! The private core calls the same handle-based transactions as the standalone
//! helper. No command dispatcher, fixture mode or foreign ABI is exposed.
#![cfg(windows)]

#[allow(dead_code, unused_imports)]
mod directory;
#[cfg(test)]
#[allow(dead_code)]
mod faults;
#[allow(dead_code)]
mod home;
#[allow(dead_code)]
mod pin;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod windows;
pub use home::append::{append_session, append_session_stream};
pub use home::archive::archive_session;
pub use home::artifact::publish_tool_result;

pub use home::boot::recover_configuration_marker;
pub use home::configuration::commit_configuration;
pub use home::journal::settle_journal;
pub use home::profile::{ProfilePin, SearchIndexPin};
pub use home::session_catalog::session_catalog;
pub use home::search_index::{SearchReceipt, SearchStage};
pub fn valid_session_id(id: &str) -> bool {
    home::replace::valid_session_id(id)
}
pub use home::replace::{replace_configuration, replace_session_stream};
