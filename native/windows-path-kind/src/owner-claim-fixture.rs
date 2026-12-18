#![cfg(windows)]

#[allow(dead_code)]
mod executable_acl;
#[allow(dead_code)]
mod ownership;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod windows;

use std::os::windows::ffi::OsStrExt;
use std::process::ExitCode;

fn main() -> ExitCode {
    let Some(path) = std::env::var_os("AVE_TEST_TARGET") else {
        return ExitCode::from(2);
    };
    match ownership::fixture_directory(&path.encode_wide().collect::<Vec<_>>()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprint!("{error}");
            ExitCode::from(4)
        }
    }
}
