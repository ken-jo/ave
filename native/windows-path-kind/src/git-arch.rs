use std::ffi::c_void;
use std::io;
use std::process::ExitCode;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn IsWow64Process2(
        process: *mut c_void,
        process_machine: *mut u16,
        native_machine: *mut u16,
    ) -> i32;
}

fn machine_reply(
    result: i32,
    _process_machine: u16,
    native_machine: u16,
) -> io::Result<(String, u8)> {
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(match native_machine {
        0x8664 => ("AMD64".into(), 0),
        0xaa64 => ("ARM64".into(), 0),
        machine => (format!("0x{machine:04X}"), 5),
    })
}

fn query(
    has_arguments: bool,
    probe: impl FnOnce() -> io::Result<(String, u8)>,
) -> io::Result<(String, u8)> {
    if has_arguments {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Expected no arguments",
        ));
    }
    probe()
}

fn main() -> ExitCode {
    let result = query(std::env::args_os().nth(1).is_some(), || {
        let mut process_machine = 0;
        let mut native_machine = 0;
        // Both output pointers refer to writable USHORTs for the duration of the call.
        let result = unsafe {
            IsWow64Process2(
                GetCurrentProcess(),
                &mut process_machine,
                &mut native_machine,
            )
        };
        machine_reply(result, process_machine, native_machine)
    });
    match result {
        Ok((reply, status)) => {
            println!("{reply}");
            ExitCode::from(status)
        }
        Err(error) => {
            eprintln!("Ave Git architecture query failed: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_native_machine() {
        for (process, native, reply, status) in [
            (0, 0x8664, "AMD64", 0),
            (0, 0xaa64, "ARM64", 0),
            (0x014c, 0x8664, "AMD64", 0),
            (0x8664, 0xaa64, "ARM64", 0),
            (0, 0x014c, "0x014C", 5),
        ] {
            assert_eq!(
                machine_reply(1, process, native).unwrap(),
                (reply.into(), status)
            );
        }
    }

    #[test]
    fn ignores_machine_outputs_on_api_failure() {
        assert!(machine_reply(0, 0, 0x8664).is_err());
    }

    #[test]
    fn rejects_arguments_before_querying() {
        assert!(query(true, || panic!("unexpected query")).is_err());
    }
}
