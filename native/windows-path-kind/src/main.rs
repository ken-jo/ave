#![cfg(windows)]

mod corp_ca;
mod directory;
mod drive_session;
mod executable_acl;
mod facts;
#[cfg(any(test, feature = "fixture"))]
#[cfg_attr(not(feature = "fixture"), allow(dead_code))]
mod faults;
mod hold;
mod home;
mod network;
mod pin;
mod policy;
mod security;
mod windows;

mod queries;
use queries::*;
use std::os::windows::ffi::OsStrExt;
use std::process::ExitCode;
use windows::*;

fn dispatch(args: &[Vec<u16>]) -> u8 {
    let (verb, rest) = args
        .split_first()
        .map_or((&[][..], &[][..]), |(verb, rest)| (verb.as_slice(), rest));
    match String::from_utf16(verb).as_deref() {
        Ok("--oem-code-page") if rest.is_empty() => {
            println!("{}", unsafe { GetOEMCP() });
            0
        }
        Ok("--mxc-policy") => policy::run(rest, false),
        Ok("--mxc-policy-held-v1") => policy::run(rest, true),
        Ok("--system-directory") => {
            if rest.is_empty() {
                print_system()
            } else {
                2
            }
        }
        Ok("--mxc-host-network") if rest.is_empty() => network::run(),
        Ok("--corp-ca-v1") if rest.is_empty() => corp_ca::run(),
        Ok("--documents-directory") if rest.is_empty() => print_documents(),
        Ok("--pin") => facts::run(rest, false),
        Ok("--dacl") => facts::run(rest, true),
        Ok("--drive-session") if rest.is_empty() => drive_session::serve(),
        Ok("--boot-path-facts") if rest.is_empty() => facts::serve_boot(),
        Ok("--executable-acl-facts") if rest.is_empty() => executable_acl::serve(),
        Ok("--hold") => hold::run(rest, hold::Options::default()),
        Ok("--hold-for-supervisor") => hold::run_for_supervisor(rest),
        Ok("--deny-acls") => facts::deny(rest),
        #[cfg(feature = "fixture")]
        Ok("--home-root-fixture") => home::fixture(rest),
        Ok("--protect-home-v1") => home::protocol::run(rest),
        Ok("--home-boot-v1") => home::boot::run(rest),
        Ok("--home-offpath-v1") => home::offpath::run(rest),
        Ok("--commit-home-config-v1") => home::configuration::run(rest),
        Ok(mode) if mode.starts_with("--dir-") => directory::run(mode, rest),
        _ if verb.starts_with(&[45, 45, 100, 105, 114, 45]) => directory::run("", rest),
        _ if rest.is_empty() && matches!(verb, [65..=90 | 97..=122, 58]) => print_mapping(verb),
        _ => {
            diagnose("usage: ave-path-kind.exe X:");
            2
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os()
        .skip(1)
        .map(|value| value.encode_wide().collect())
        .collect();
    ExitCode::from(dispatch(&args))
}
