// Test-only hooks compiled into ave-job-policy-reader-test.exe alone.

use crate::launcher::{hold_transfer, inherited_handle};
use crate::win32::{self, Handle, StartupInfoEx};
use core::ptr::{null, null_mut};

/// Whether AVE_TEST_POLICY_FAULT names `fault`.
pub fn fault(name: &str) -> bool {
    let (length, buffer) = win32::environment_into("AVE_TEST_POLICY_FAULT", 32);
    length != 0 && win32::until_nul(&buffer).iter().copied().eq(name.encode_utf16())
}

/// Reports `phase` on the fixture gate (handle 7) and waits for its `+`.
pub fn wait(phase: u8) -> bool {
    let gate = inherited_handle(7);
    let mut phase = phase;
    let mut next = 0u8;
    hold_transfer(gate, true, (&raw mut phase).cast(), 1) && hold_transfer(gate, false, (&raw mut next).cast(), 1) && next == b'+'
}

/// The bytes one reader drains from the policy pipe `name`, or `u32::MAX` on failure.
pub fn policy_bytes(name: &[u16]) -> u32 {
    let path = win32::terminated(name);
    // SAFETY: `path` is NUL-terminated.
    let reader = unsafe { win32::CreateFileW(path.as_ptr(), win32::GENERIC_READ, 0, null(), win32::OPEN_EXISTING, 0, null_mut()) };
    if reader == win32::INVALID_HANDLE_VALUE {
        return u32::MAX;
    }
    let mut total = 0u32;
    let mut buffer = [0u8; 4096];
    loop {
        let mut read = 0u32;
        // SAFETY: `buffer` holds 4096 bytes.
        if unsafe { win32::ReadFile(reader, buffer.as_mut_ptr().cast(), buffer.len() as u32, &mut read, null_mut()) } == 0 {
            let error = win32::last_error();
            if error != win32::ERROR_BROKEN_PIPE && error != win32::ERROR_PIPE_NOT_CONNECTED && error != win32::ERROR_NO_DATA {
                total = u32::MAX;
            }
            break;
        }
        if read == 0 {
            break;
        }
        total = total.wrapping_add(read);
    }
    win32::close(reader);
    total
}

/// Prints how many policy bytes this launcher and a sibling started with its startup state can read.
pub fn measure_other_readers(own: &[u16], startup: &StartupInfoEx) {
    let (length, buffer) = win32::environment_into("AVE_TEST_POLICY_READER_PIPE", 128);
    if length == 0 || length >= 128 {
        return;
    }
    let pipe = win32::until_nul(&buffer).to_vec();
    let launcher_bytes = policy_bytes(&pipe);
    let mut command: Vec<u16> = "\"".encode_utf16().collect();
    command.extend_from_slice(own);
    command.extend("\" --test-policy-reader ".encode_utf16());
    command.extend_from_slice(&pipe);
    command.push(0);
    let application = win32::terminated(own);
    let mut sibling = win32::ProcessInformation::default();
    let mut sibling_bytes = u32::MAX;
    // SAFETY: the startup state and its attribute list are still alive in the caller.
    let created = unsafe {
        win32::CreateProcessW(
            application.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            win32::EXTENDED_STARTUPINFO_PRESENT | win32::CREATE_NO_WINDOW,
            null(),
            null(),
            &startup.startup,
            &mut sibling,
        ) != 0
    };
    if created {
        // SAFETY: waits on and reads the sibling this function created.
        unsafe {
            if win32::WaitForSingleObject(sibling.process(), 5000) == win32::WAIT_OBJECT_0 {
                win32::GetExitCodeProcess(sibling.process(), &mut sibling_bytes);
            }
        }
        win32::close(sibling.process());
        win32::close(sibling.thread());
    }
    win32::write_text(win32::STD_OUTPUT_HANDLE, &format!("other-readers {launcher_bytes} {sibling_bytes}\n"));
}

/// Substitutes the decoy image for the section check after the real identity matched.
pub fn decoy_image(open: impl Fn(&[u16]) -> Handle) -> Option<Handle> {
    let (length, buffer) = win32::environment_into("AVE_TEST_MAPPED_IMAGE_DECOY", 32768);
    if length == 0 || length >= 32768 {
        return None;
    }
    let image = open(&buffer);
    if image == win32::INVALID_HANDLE_VALUE { None } else { Some(image) }
}
