use crate::windows::*;
use std::ffi::c_void;
use std::ptr::null_mut;

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHGetKnownFolderPath(id: *const Guid, flags: u32, token: Raw, path: *mut *mut u16) -> i32;
}

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoInitializeEx(reserved: Raw, flags: u32) -> i32;
    fn CoUninitialize();
    fn CoTaskMemFree(memory: *mut c_void);
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

struct KnownFolder(*mut u16);

impl Drop for KnownFolder {
    fn drop(&mut self) {
        unsafe {
            CoTaskMemFree(self.0.cast());
        }
    }
}

pub(crate) fn print_documents() -> u8 {
    const DOCUMENTS: Guid = Guid(
        0xfdd39ad0,
        0x238f,
        0x46af,
        [0xad, 0xb4, 0x6c, 0x85, 0x48, 0x03, 0x69, 0xc7],
    );
    if unsafe { CoInitializeEx(null_mut(), 2) } < 0 {
        return 4;
    }
    let _apartment = Apartment;
    let mut folder = KnownFolder(null_mut());
    if unsafe { SHGetKnownFolderPath(&DOCUMENTS, 0x4000, null_mut(), &mut folder.0) } < 0
        || folder.0.is_null()
    {
        return 4;
    }
    let text = unsafe { wide_z(folder.0) };
    if text.is_empty() {
        return 4;
    }
    if emit(&String::from_utf16_lossy(&text)).is_ok() {
        0
    } else {
        3
    }
}

pub(crate) fn print_system() -> u8 {
    let mut buffer = vec![0; 260];
    loop {
        let length =
            unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        if length == 0 {
            diagnose(&format!("GetSystemDirectoryW failed: {}", last_error()));
            return 4;
        }
        if length < buffer.len() {
            if emit(&String::from_utf16_lossy(&buffer[..length])).is_ok() {
                return 0;
            }
            diagnose("could not write the system directory");
            return 3;
        }
        if length >= 32768 {
            diagnose("system directory exceeds the path limit");
            return 4;
        }
        buffer.resize(length + 1, 0);
    }
}

pub(crate) fn drive_mapping(name: &[u16]) -> Result<String, String> {
    let mapping =
        dos_device_mapping(name).map_err(|error| format!("QueryDosDeviceW failed: {error}"))?;
    if mapping.is_empty() {
        return Err("QueryDosDeviceW returned an empty mapping".into());
    }
    Ok(String::from_utf16_lossy(&mapping))
}

pub(crate) fn print_mapping(name: &[u16]) -> u8 {
    let mapping = match drive_mapping(name) {
        Ok(mapping) => mapping,
        Err(error) => {
            diagnose(&error);
            return 1;
        }
    };
    if emit(&mapping).is_err() {
        diagnose("could not write the mapping");
        return 3;
    }
    0
}
