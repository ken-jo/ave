//! Stateless, read-only Windows facts shared by the standalone helper and ave-core.
//! Keep this module std-only so the offline path helper still builds in one invocation.

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetOEMCP() -> u32;
    fn GetLastError() -> u32;
    pub(crate) fn QueryDosDeviceW(name: *const u16, text: *mut u16, len: u32) -> u32;
    fn GetSystemDirectoryW(text: *mut u16, len: u32) -> u32;
}

pub fn oem_code_page() -> u32 {
    unsafe { GetOEMCP() }
}

pub fn last_error() -> u32 {
    unsafe { GetLastError() }
}

pub fn c_wide(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len() + 1);
    out.extend_from_slice(text);
    out.push(0);
    out
}

pub fn before_nul(text: &[u16]) -> &[u16] {
    &text[..text
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(text.len())]
}

pub fn dos_device_mapping(name: &[u16]) -> Result<Vec<u16>, u32> {
    let name = c_wide(name);
    let mut buffer = vec![0; 1024];
    loop {
        if unsafe { QueryDosDeviceW(name.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) } != 0
        {
            buffer.truncate(before_nul(&buffer).len());
            return Ok(buffer);
        }
        let error = last_error();
        if error != 122 || buffer.len() >= 1 << 20 {
            return Err(error);
        }
        buffer.resize(buffer.len() * 4, 0);
    }
}

pub fn system_directory() -> Result<String, String> {
    let mut buffer = vec![0; 260];
    loop {
        let length =
            unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        if length == 0 {
            return Err(format!("GetSystemDirectoryW failed: {}", last_error()));
        }
        if length < buffer.len() {
            return Ok(String::from_utf16_lossy(&buffer[..length]));
        }
        if length >= 32768 {
            return Err("system directory exceeds the path limit".into());
        }
        buffer.resize(length + 1, 0);
    }
}
