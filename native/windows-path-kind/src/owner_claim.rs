#![cfg(windows)]

#[allow(dead_code)]
mod executable_acl;
mod ownership;
#[allow(dead_code)]
mod security;
#[allow(dead_code)]
mod windows;

fn main() -> std::process::ExitCode {
    ownership::serve_claim()
}
