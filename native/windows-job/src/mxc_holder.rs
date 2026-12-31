// The MXC holder already owns the job. This mode inherits it and retains only
// the workload streams, leaving the supervisor's control handles isolated.

use crate::cmdline::{self, holder_absolute_path, token_end};
use crate::launcher::panic_state;
#[cfg(feature = "fixture-policy-reader")]
use crate::policy_fixture;
use crate::win32::{self, Handle};
use core::mem::size_of;
use core::ptr::{null, null_mut};
use core::sync::atomic::Ordering;

/// Writes the 12-byte `AVEMXC01` startup record with `error`.
pub fn write_record(stderr: Handle, error: u32) -> bool {
    let mut record = [0u8; 12];
    record[..8].copy_from_slice(b"AVEMXC01");
    record[8..].copy_from_slice(&error.to_le_bytes());
    win32::write_all(stderr, &record)
}

fn report(stderr: Handle, error: u32) -> bool {
    panic_state::HOLDER_REPORTED.store(true, Ordering::SeqCst);
    write_record(stderr, error)
}

fn open_image_for_identity(path: &[u16]) -> Handle {
    let path = win32::terminated(win32::until_nul(path));
    // SAFETY: `path` is NUL-terminated.
    unsafe {
        win32::CreateFileW(
            path.as_ptr(),
            win32::FILE_READ_ATTRIBUTES | win32::FILE_EXECUTE | win32::SYNCHRONIZE,
            win32::FILE_SHARE_READ,
            null(),
            win32::OPEN_EXISTING,
            win32::FILE_FLAG_BACKUP_SEMANTICS | win32::FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    }
}

type QueryInformationProcess = unsafe extern "system" fn(Handle, u32, *mut core::ffi::c_void, u32, *mut u32) -> i32;

pub(crate) fn image_section_matches(process: Handle, image: Handle) -> bool {
    let ntdll = win32::wide("ntdll.dll");
    // SAFETY: ntdll is loaded in every process.
    let module = unsafe { win32::GetModuleHandleW(ntdll.as_ptr()) };
    if module.is_null() {
        return false;
    }
    // SAFETY: looks up an export by its NUL-terminated name.
    let entry = unsafe { win32::GetProcAddress(module, c"NtQueryInformationProcess".as_ptr().cast()) };
    if entry.is_null() {
        return false;
    }
    // SAFETY: NtQueryInformationProcess has this signature on every supported Windows.
    let query: QueryInformationProcess = unsafe { core::mem::transmute(entry) };
    // Use the native 32-bit class value because the SDK enum omits ProcessImageFileMapping.
    const PROCESS_IMAGE_FILE_MAPPING: u32 = 44;
    let mut image = image;
    // SAFETY: the class takes the image file handle in a HANDLE-sized buffer.
    unsafe { query(process, PROCESS_IMAGE_FILE_MAPPING, (&raw mut image).cast(), size_of::<Handle>() as u32, null_mut()) == 0 }
}

fn mapped_image_matches(process: Handle, expected: &[u8; 24]) -> bool {
    #[cfg(feature = "fixture-policy-reader")]
    if policy_fixture::fault("mapped image query") {
        return false;
    }
    const GLOBAL_ROOT: &str = "\\\\?\\GLOBALROOT";
    let prefix = GLOBAL_ROOT.encode_utf16().count();
    let mut path = vec![0u16; 32768];
    path[..prefix].copy_from_slice(&GLOBAL_ROOT.encode_utf16().collect::<Vec<_>>());
    let mut length = (path.len() - prefix) as u32;
    // SAFETY: the native name goes after the prefix within the buffer's remaining units.
    if unsafe { win32::QueryFullProcessImageNameW(process, win32::PROCESS_NAME_NATIVE, path[prefix..].as_mut_ptr(), &mut length) } == 0
        || length <= 8
        || !cmdline::starts_with_ignore_case(&path[prefix..], "\\Device\\")
    {
        return false;
    }
    #[allow(unused_mut)]
    let mut image = open_image_for_identity(&path);
    if image == win32::INVALID_HANDLE_VALUE {
        return false;
    }
    let mut actual = win32::FileIdInfo::default();
    // SAFETY: `actual` matches FILE_ID_INFO.
    let obtained = unsafe {
        win32::GetFileInformationByHandleEx(image, win32::FILE_ID_INFO_CLASS, (&raw mut actual).cast(), size_of::<win32::FileIdInfo>() as u32)
    } != 0;
    if !obtained || expected[..8] != actual.volume_serial_number.to_le_bytes() || expected[8..] != actual.file_id {
        win32::close(image);
        return false;
    }
    #[cfg(feature = "fixture-policy-reader")]
    if policy_fixture::fault("mapped image binding") {
        // Substitute only the handle passed to the section check after verifying the real image identity.
        win32::close(image);
        match policy_fixture::decoy_image(open_image_for_identity) {
            Some(decoy) => image = decoy,
            None => return false,
        }
    }
    let matches = image_section_matches(process, image);
    win32::close(image);
    matches
}

fn read_directory(key: &str) -> Vec<u16> {
    let name = win32::wide(key);
    // SAFETY: the sizing call writes nothing.
    let units = unsafe { win32::GetEnvironmentVariableW(name.as_ptr(), null_mut(), 0) };
    if units == 0 || units > 32767 {
        return Vec::new();
    }
    let mut value = vec![0u16; units as usize];
    // SAFETY: `value` holds `units` units.
    if unsafe { win32::GetEnvironmentVariableW(name.as_ptr(), value.as_mut_ptr(), units) } != units - 1 {
        return Vec::new();
    }
    value.truncate(units as usize - 1);
    if !holder_absolute_path(&value) {
        return Vec::new();
    }
    let path = win32::terminated(&value);
    // SAFETY: `path` is NUL-terminated.
    let attributes = unsafe { win32::GetFileAttributesW(path.as_ptr()) };
    if attributes == win32::INVALID_FILE_ATTRIBUTES
        || attributes & win32::FILE_ATTRIBUTE_DIRECTORY == 0
        || attributes & win32::FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Vec::new();
    }
    value
}

fn set_environment(key: &str, value: &[u16]) -> bool {
    let key = win32::wide(key);
    let value = win32::terminated(value);
    // SAFETY: both strings are NUL-terminated.
    unsafe { win32::SetEnvironmentVariableW(key.as_ptr(), value.as_ptr()) != 0 }
}

pub fn run(holder_mode: &str) -> u32 {
    let stderr = win32::std_handle(win32::STD_ERROR_HANDLE);
    panic_state::HOLDER_STDERR.store(stderr, Ordering::SeqCst);
    let fail_start = |error: u32| -> u32 {
        report(stderr, if error != 0 { error } else { win32::ERROR_GEN_FAILURE });
        125
    };
    let mut in_job = 0i32;
    // SAFETY: queries the current process's job membership.
    if unsafe { win32::IsProcessInJob(win32::CURRENT_PROCESS, null_mut(), &mut in_job) } == 0 {
        return fail_start(win32::last_error());
    }
    if in_job == 0 {
        return fail_start(win32::ERROR_ACCESS_DENIED);
    }
    let command = cmdline::command_line();
    let mode: Vec<u16> = format!(" {holder_mode} --image-id ").encode_utf16().collect();
    let prefix = token_end(command, 0);
    let Some(prefix) = prefix.filter(|&prefix| command[prefix..].starts_with(&mode))
    else {
        return fail_start(win32::ERROR_INVALID_PARAMETER);
    };
    if command.len() >= 32767 || command.iter().any(|&unit| unit == u16::from(b'\r') || unit == u16::from(b'\n')) {
        return fail_start(win32::ERROR_INVALID_PARAMETER);
    }
    let Some((expected, original)) = cmdline::decode_image_identity(command, prefix + mode.len()) else {
        return fail_start(win32::ERROR_INVALID_PARAMETER);
    };
    let Some(end) = token_end(command, original) else {
        return fail_start(win32::ERROR_INVALID_PARAMETER);
    };
    let quoted = usize::from(command[original] == u16::from(b'"'));
    let image = &command[original + quoted..end - quoted];
    if !holder_absolute_path(image) || image.len() < 4 || !cmdline::equals_ignore_case(&image[image.len() - 4..], ".exe") {
        return fail_start(win32::ERROR_INVALID_NAME);
    }
    let home = read_directory("HOME");
    let temp = read_directory("TMPDIR");
    let leaf = home.iter().rposition(|&unit| unit == u16::from(b'\\')).map_or(0, |index| index + 1);
    let mut expected_temp = home[..leaf].to_vec();
    expected_temp.extend("temp".encode_utf16());
    let temp_leaf = temp.iter().rposition(|&unit| unit == u16::from(b'\\')).map_or(0, |index| index + 1);
    let matching_temp = if holder_mode == "--mxc-holder" {
        temp == expected_temp
    } else {
        cmdline::equals(&temp[temp_leaf..], "temp")
    };
    if home.is_empty() || !cmdline::equals(&home[leaf..], "home") || !matching_temp {
        return fail_start(win32::ERROR_INVALID_ENVIRONMENT);
    }
    for key in ["TEMP", "TMP", "TMPDIR"] {
        if !set_environment(key, &temp) {
            return fail_start(win32::last_error());
        }
    }
    if !set_environment("LOCALAPPDATA", &home) {
        return fail_start(win32::last_error());
    }

    let streams = [win32::std_handle(win32::STD_INPUT_HANDLE), win32::std_handle(win32::STD_OUTPUT_HANDLE), stderr];
    let mut inherited: [Handle; 3] = [null_mut(); 3];
    let close_inherited = |inherited: &[Handle; 3]| {
        for &stream in inherited {
            if !stream.is_null() {
                win32::close(stream);
            }
        }
    };
    for index in 0..streams.len() {
        if win32::file_type(streams[index]) != win32::FILE_TYPE_PIPE {
            close_inherited(&inherited);
            return fail_start(win32::ERROR_INVALID_HANDLE);
        }
        // SAFETY: duplicates this process's own standard handle into an inheritable copy.
        if unsafe {
            win32::DuplicateHandle(win32::CURRENT_PROCESS, streams[index], win32::CURRENT_PROCESS, &mut inherited[index], 0, 1, win32::DUPLICATE_SAME_ACCESS)
        } == 0
        {
            let error = win32::last_error();
            close_inherited(&inherited);
            return fail_start(error);
        }
    }
    let mut attributes = match win32::AttributeList::new(1) {
        Ok(attributes) => attributes,
        Err(error) => {
            close_inherited(&inherited);
            return fail_start(error);
        }
    };
    let mut startup = win32::StartupInfoEx::zeroed();
    startup.startup.flags = win32::STARTF_USESTDHANDLES;
    startup.startup.std_input = inherited[0];
    startup.startup.std_output = inherited[1];
    startup.startup.std_error = inherited[2];
    startup.attributes = attributes.as_ptr();
    let mut child = win32::ProcessInformation::default();
    let application = win32::terminated(image);
    let mut mutable_command = win32::terminated(&command[original..]);
    let created = attributes.update(win32::PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited.as_ptr(), size_of::<[Handle; 3]>())
        // SAFETY: every pointer stays alive for the call.
        && unsafe {
            win32::CreateProcessW(
                application.as_ptr(),
                mutable_command.as_mut_ptr(),
                null(),
                null(),
                1,
                win32::EXTENDED_STARTUPINFO_PRESENT | win32::CREATE_SUSPENDED,
                null(),
                null(),
                &startup.startup,
                &mut child,
            )
        } != 0;
    let error = if created { win32::ERROR_SUCCESS } else { win32::last_error() };
    if created {
        panic_state::HOLDER_CHILD.store(child.process(), Ordering::SeqCst);
    }
    attributes.delete();
    close_inherited(&inherited);
    if !created {
        return fail_start(error);
    }
    // SAFETY: queries the suspended child's job membership.
    let queried = unsafe { win32::IsProcessInJob(child.process(), null_mut(), &mut in_job) } != 0;
    if !queried || in_job == 0 {
        let job_error = if queried { win32::ERROR_ACCESS_DENIED } else { win32::last_error() };
        // SAFETY: terminates the suspended child this process created.
        unsafe { win32::TerminateProcess(child.process(), 125) };
        win32::close(child.thread());
        win32::close(child.process());
        return fail_start(job_error);
    }
    if !mapped_image_matches(child.process(), &expected) {
        // SAFETY: terminates the suspended child this process created.
        unsafe { win32::TerminateProcess(child.process(), 125) };
        win32::close(child.thread());
        win32::close(child.process());
        return fail_start(win32::ERROR_FILE_INVALID);
    }
    let reported = report(stderr, win32::ERROR_SUCCESS);
    for index in 0..streams.len() {
        if !streams[..index].contains(&streams[index]) {
            win32::close(streams[index]);
        }
    }
    // SAFETY: resumes or terminates the suspended child this process created.
    if !reported || unsafe { win32::ResumeThread(child.thread()) } == u32::MAX {
        unsafe { win32::TerminateProcess(child.process(), 125) };
    }
    win32::close(child.thread());
    let mut exit_code = 125u32;
    // SAFETY: waits for and reads the child this process created.
    unsafe {
        if win32::WaitForSingleObject(child.process(), win32::INFINITE) == win32::WAIT_OBJECT_0 {
            win32::GetExitCodeProcess(child.process(), &mut exit_code);
        }
    }
    win32::close(child.process());
    exit_code
}
