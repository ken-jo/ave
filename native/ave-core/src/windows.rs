use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, BorrowedHandle};

type Handle = *mut c_void;

#[repr(C)]
#[derive(Default)]
struct StartupInfo {
    size: u32,
    strings: [Handle; 3],
    window: [u32; 8],
    show: u16,
    extra_size: u16,
    extra: *const u8,
    streams: [Handle; 3],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetFileInformationByHandleEx(file: Handle, class: i32, info: Handle, len: u32) -> i32;
    fn GetStartupInfoW(info: *mut StartupInfo);
    fn GetFileType(file: Handle) -> u32;
    fn SetHandleInformation(file: Handle, mask: u32, flags: u32) -> i32;
    fn SetStdHandle(stream: u32, file: Handle) -> i32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetTokenInformation(
        token: Handle,
        class: i32,
        buffer: Handle,
        len: u32,
        used: *mut u32,
    ) -> i32;
}

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptOpenAlgorithmProvider(
        alg: *mut Handle,
        name: *const u16,
        provider: *const u16,
        flags: u32,
    ) -> i32;
    fn BCryptHash(
        alg: Handle,
        key: Handle,
        key_len: u32,
        data: *const u8,
        len: u32,
        output: *mut u8,
        output_len: u32,
    ) -> i32;
    fn BCryptCloseAlgorithmProvider(alg: Handle, flags: u32) -> i32;
}

pub fn authenticate(key: &[u8; 32], data: &[u8]) -> io::Result<[u8; 32]> {
    let mut alg = std::ptr::null_mut();
    let name: Vec<u16> = "SHA256\0".encode_utf16().collect();
    let mut output = [0; 32];
    // BCRYPT_ALG_HANDLE_HMAC_FLAG selects keyed hashing. All buffers live through the calls.
    unsafe {
        if BCryptOpenAlgorithmProvider(&mut alg, name.as_ptr(), std::ptr::null(), 8) < 0 {
            return Err(io::Error::other("HMAC unavailable"));
        }
        let status = BCryptHash(
            alg,
            key.as_ptr().cast_mut().cast(),
            32,
            data.as_ptr(),
            data.len() as u32,
            output.as_mut_ptr(),
            32,
        );
        BCryptCloseAlgorithmProvider(alg, 0);
        if status < 0 {
            return Err(io::Error::other("HMAC failed"));
        }
    }
    Ok(output)
}

pub fn require_host_token() -> io::Result<()> {
    // TokenIsAppContainer and TokenIntegrityLevel on the current process token.
    let query = |class, buffer: &mut [usize]| {
        let mut used = 0;
        let size = size_of_val(buffer) as u32;
        // The pseudo-handle needs no close. The aligned output is bounded by size.
        if unsafe {
            GetTokenInformation(
                -4isize as Handle,
                class,
                buffer.as_mut_ptr().cast(),
                size,
                &mut used,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(used as usize)
    };
    let mut container = [0];
    let mut label = [0usize; 32];
    if query(29, &mut container)? != 4 || container[0] != 0 {
        return Err(io::Error::other("Expected host token"));
    }
    let used = query(25, &mut label)?;
    // Mandatory labels use S-1-16-RID. Validate the in-buffer SID before reading the RID.
    let start = label.as_ptr() as usize;
    let offset = label[0].wrapping_sub(start);
    if used > size_of_val(&label) || offset.saturating_add(12) > used {
        return Err(io::Error::other("Invalid token label"));
    }
    let sid = unsafe { std::slice::from_raw_parts(label.as_ptr().cast::<u8>().add(offset), 12) };
    if sid[..8] != [1, 1, 0, 0, 0, 0, 0, 16]
        || u32::from_le_bytes(sid[8..].try_into().unwrap()) < 0x2000
    {
        return Err(io::Error::other("Expected host integrity"));
    }
    Ok(())
}

pub fn owner_pipe() -> io::Result<File> {
    let mut info = StartupInfo::default();
    let invalid = || io::Error::other("Missing owner pipe");
    // The inherited descriptor block is count, one flag per fd, then the raw handles.
    unsafe { GetStartupInfoW(&mut info) };
    if info.extra.is_null() || info.extra_size as usize != 4 + 4 * (1 + size_of::<usize>()) {
        return Err(invalid());
    }
    let block = unsafe { std::slice::from_raw_parts(info.extra, info.extra_size.into()) };
    if block[..8] != [4, 0, 0, 0, 9, 9, 9, 9] {
        return Err(invalid());
    }
    let mut pipes = [std::ptr::null_mut(); 4];
    for (index, bytes) in block[8..].chunks_exact(size_of::<usize>()).enumerate() {
        let handle = usize::from_le_bytes(bytes.try_into().unwrap()) as Handle;
        if pipes[..index].contains(&handle)
            || unsafe { GetFileType(handle) } != 3
            || unsafe { SetHandleInformation(handle, 1, 0) } == 0
        {
            return Err(invalid());
        }
        pipes[index] = handle;
    }
    // Install the already inherited descriptors as standard streams. Sending
    // them a second time via startup standard handles duplicates each pipe.
    for (stream, handle) in [-10i32, -11, -12].into_iter().zip(pipes) {
        if unsafe { SetStdHandle(stream as u32, handle) } == 0 {
            return Err(invalid());
        }
    }
    // The CRT owns fd 3 for the process lifetime. The validated pipe is live
    // through duplication here, before any monitor thread can start.
    monitor_file(unsafe { BorrowedHandle::borrow_raw(pipes[3]) })
}

fn monitor_file(descriptor: BorrowedHandle<'_>) -> io::Result<File> {
    descriptor.try_clone_to_owned().map(File::from)
}

pub fn image_identity(chain: &[File]) -> io::Result<String> {
    let image = chain
        .last()
        .ok_or_else(|| io::Error::other("Empty image chain"))?;
    let mut id = [0u8; 24];
    // FileIdInfo includes both the volume serial and the full file identifier.
    if unsafe {
        GetFileInformationByHandleEx(image.as_raw_handle(), 18, id.as_mut_ptr().cast(), 24)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(id.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn hold_image() -> io::Result<Vec<File>> {
    let mut args = std::env::args_os();
    let image = args.next().unwrap_or_default();
    let invalid = || io::Error::other("Invalid helper image path");
    let prefix = r"\\?\GLOBALROOT\Device\HarddiskVolume";
    let (volume, tail) = image
        .to_str()
        .and_then(|path| path.strip_prefix(prefix))
        .and_then(|path| path.split_once('\\'))
        .ok_or_else(invalid)?;
    if args.next().is_some() || volume.is_empty() || !volume.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    // Main retains the original volume chain until our authenticated ready receipt.
    let mut path = format!("{prefix}{volume}");
    let mut held = Vec::new();
    let mut parts = tail.split('\\').peekable();
    while let Some(part) = parts.next() {
        if matches!(part, "" | "." | "..") || part.contains([':', '/']) {
            return Err(invalid());
        }
        path.push('\\');
        path.push_str(part);
        let directory = parts.peek().is_some();
        let file = OpenOptions::new()
            .read(true)
            .access_mode(if directory { 1 } else { 0x80000000 })
            .share_mode(1)
            .custom_flags(0x02200000)
            .open(&path)?;
        let attrs = file.metadata()?.file_attributes();
        if attrs & 0x400 != 0 || (attrs & 0x10 != 0) != directory {
            return Err(invalid());
        }
        held.push(file);
    }
    Ok(held)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::windows::io::{AsHandle, AsRawHandle};

    #[test]
    fn dropping_monitor_does_not_close_descriptor() {
        let original = File::open("NUL").unwrap();
        let monitor = monitor_file(original.as_handle()).unwrap();
        assert_ne!(original.as_raw_handle(), monitor.as_raw_handle());
        drop(monitor);
        original.try_clone().unwrap();
    }
}
