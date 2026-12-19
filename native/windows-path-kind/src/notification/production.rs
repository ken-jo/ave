//! Production adapters: the process token, known folders, current-user
//! registry handles and the same automation objects the PowerShell
//! implementation used (WScript.Shell, Shell.Application and the WMI
//! scripting locator for `Win32_Process.GetOwnerSid`). Only the production
//! executable compiles this module.

use std::ffi::c_void;
use std::ptr::null_mut;

use crate::notification::files::os_error;
use crate::notification::token::current_user_sid;
use crate::notification::paths::{directory_name, file_name, wide};
use crate::notification::registry::{error_label, Key, View};
use crate::notification::{Platform, ProcessOwner, ShortcutRecord};

type Raw = *mut c_void;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Raw;
    fn GetLastError() -> u32;
    fn IsWow64Process2(process: Raw, process_machine: *mut u16, native_machine: *mut u16) -> i32;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegOpenKeyExW(key: Raw, subkey: *const u16, options: u32, access: u32, result: *mut Raw) -> i32;
    fn RegQueryValueExW(key: Raw, name: *const u16, reserved: *mut u32, kind: *mut u32, data: *mut u8, size: *mut u32) -> i32;
    fn RegDeleteValueW(key: Raw, name: *const u16) -> i32;
    fn RegCloseKey(key: Raw) -> i32;
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn SHGetFolderPathW(owner: Raw, folder: i32, token: Raw, flags: u32, path: *mut u16) -> i32;
}

#[repr(C)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

const IID_NULL: Guid = Guid { data1: 0, data2: 0, data3: 0, data4: [0; 8] };
const IID_IDISPATCH: Guid = Guid { data1: 0x0002_0400, data2: 0, data3: 0, data4: [0xc0, 0, 0, 0, 0, 0, 0, 0x46] };
const IID_IENUMVARIANT: Guid = Guid { data1: 0x0002_0404, data2: 0, data3: 0, data4: [0xc0, 0, 0, 0, 0, 0, 0, 0x46] };

/// `VARIANT`: a 16-bit type, three reserved words and a pointer-sized pair.
#[repr(C)]
struct Variant {
    vt: u16,
    reserved: [u16; 3],
    value: [usize; 2],
}

const VT_EMPTY: u16 = 0;
const VT_NULL: u16 = 1;
const VT_BSTR: u16 = 8;
const VT_DISPATCH: u16 = 9;
const VT_UNKNOWN: u16 = 13;

#[repr(C)]
struct DispParams {
    args: *mut Variant,
    named: *mut i32,
    count: u32,
    named_count: u32,
}

#[repr(C)]
struct ExcepInfo {
    code: u16,
    reserved: u16,
    source: *mut u16,
    description: *mut u16,
    help_file: *mut u16,
    help_context: u32,
    reserved_pointer: Raw,
    deferred_fill_in: Option<unsafe extern "system" fn(*mut ExcepInfo) -> i32>,
    scode: i32,
}

#[repr(C)]
struct DispatchVtbl {
    query_interface: unsafe extern "system" fn(Raw, *const Guid, *mut Raw) -> i32,
    add_ref: unsafe extern "system" fn(Raw) -> u32,
    release: unsafe extern "system" fn(Raw) -> u32,
    get_type_info_count: usize,
    get_type_info: usize,
    get_ids_of_names: unsafe extern "system" fn(Raw, *const Guid, *const *const u16, u32, u32, *mut i32) -> i32,
    invoke: unsafe extern "system" fn(Raw, i32, *const Guid, u32, u16, *mut DispParams, *mut Variant, *mut ExcepInfo, *mut u32) -> i32,
}

#[repr(C)]
struct EnumVariantVtbl {
    query_interface: usize,
    add_ref: usize,
    release: unsafe extern "system" fn(Raw) -> u32,
    next: unsafe extern "system" fn(Raw, u32, *mut Variant, *mut u32) -> i32,
}

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoInitializeEx(reserved: Raw, flags: u32) -> i32;
    fn CoUninitialize();
    fn CLSIDFromProgID(program: *const u16, clsid: *mut Guid) -> i32;
    fn CoCreateInstance(clsid: *const Guid, outer: Raw, context: u32, iid: *const Guid, object: *mut Raw) -> i32;
}

#[link(name = "oleaut32")]
unsafe extern "system" {
    fn SysAllocStringLen(text: *const u16, length: u32) -> *mut u16;
    fn SysFreeString(text: *mut u16);
    fn SysStringLen(text: *const u16) -> u32;
    fn VariantClear(variant: *mut Variant) -> i32;
    fn VariantChangeTypeEx(destination: *mut Variant, source: *const Variant, locale: u32, flags: u16, vt: u16) -> i32;
}

const COINIT_APARTMENTTHREADED: u32 = 2;
const CLSCTX_SERVER: u32 = 0x15;
const DISPATCH_METHOD: u16 = 1;
const DISPATCH_PROPERTYGET: u16 = 2;
const DISP_E_EXCEPTION: i32 = 0x8002_0009_u32 as i32;
const DISPID_NEWENUM: i32 = -4;
const LOCALE_USER_DEFAULT: u32 = 0x400;
const LOCALE_INVARIANT: u32 = 0x7f;
const VARIANT_ALPHABOOL: u16 = 2;

fn hresult(operation: &str, code: i32) -> String {
    format!("{operation} failed (HRESULT 0x{:08X})", code as u32)
}

struct Bstr(*mut u16);

impl Bstr {
    fn new(text: &str) -> Result<Self, String> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let length = u32::try_from(units.len()).map_err(|_| "automation string is too long")?;
        let raw = unsafe { SysAllocStringLen(units.as_ptr(), length) };
        if raw.is_null() {
            return Err("could not allocate an automation string".into());
        }
        Ok(Self(raw))
    }
}

impl Drop for Bstr {
    fn drop(&mut self) {
        unsafe { SysFreeString(self.0) };
    }
}

fn bstr_text(raw: *const u16) -> String {
    if raw.is_null() {
        return String::new();
    }
    // A BSTR carries its length; the units are valid for that many elements.
    let units = unsafe { std::slice::from_raw_parts(raw, SysStringLen(raw) as usize) };
    String::from_utf16_lossy(units)
}

fn take_exception_description(status: i32, exception: &mut ExcepInfo) -> String {
    if status == DISP_E_EXCEPTION {
        if let Some(fill_in) = exception.deferred_fill_in.take() {
            let _ = unsafe { fill_in(exception) };
        }
    }
    let description = bstr_text(exception.description);
    for text in [exception.source, exception.description, exception.help_file] {
        if !text.is_null() {
            unsafe { SysFreeString(text) };
        }
    }
    exception.source = null_mut();
    exception.description = null_mut();
    exception.help_file = null_mut();
    description
}

/// A result variant owned by this process and cleared on drop.
struct OwnedVariant(Variant);

impl Drop for OwnedVariant {
    fn drop(&mut self) {
        unsafe { VariantClear(&mut self.0) };
    }
}

impl OwnedVariant {
    fn empty() -> Self {
        Self(Variant { vt: VT_EMPTY, reserved: [0; 3], value: [0; 2] })
    }

    /// PowerShell's `[string]` of a COM value: null is empty, a string is
    /// itself and anything else uses the invariant automation conversion.
    fn text(&self) -> Result<String, String> {
        match self.0.vt {
            VT_EMPTY | VT_NULL => Ok(String::new()),
            VT_BSTR => Ok(bstr_text(self.0.value[0] as *const u16)),
            _ => {
                let mut converted = OwnedVariant::empty();
                let status = unsafe { VariantChangeTypeEx(&mut converted.0, &self.0, LOCALE_INVARIANT, VARIANT_ALPHABOOL, VT_BSTR) };
                if status < 0 {
                    return Err(hresult("converting an automation value", status));
                }
                converted.text()
            }
        }
    }

    /// Takes the object out of a dispatch or unknown result; `None` for null.
    fn into_dispatch(mut self) -> Result<Option<Dispatch>, String> {
        let pointer = self.0.value[0] as Raw;
        match self.0.vt {
            VT_DISPATCH if !pointer.is_null() => {
                self.0.vt = VT_EMPTY;
                Ok(Some(Dispatch(pointer)))
            }
            VT_UNKNOWN if !pointer.is_null() => {
                let mut object = null_mut();
                // IUnknown's first slot is QueryInterface in every COM vtable.
                let vtbl = unsafe { &**(pointer as *mut *const DispatchVtbl) };
                let status = unsafe { (vtbl.query_interface)(pointer, &IID_IDISPATCH, &mut object) };
                if status < 0 {
                    return Err(hresult("querying an automation object", status));
                }
                Ok(Some(Dispatch(object)))
            }
            VT_EMPTY | VT_NULL | VT_DISPATCH | VT_UNKNOWN => Ok(None),
            _ => Err("an automation call returned an unexpected value type".into()),
        }
    }
}

/// An owned `IDispatch` reference, released on drop.
struct Dispatch(Raw);

impl Drop for Dispatch {
    fn drop(&mut self) {
        unsafe { (self.vtbl().release)(self.0) };
    }
}

impl Dispatch {
    fn vtbl(&self) -> &DispatchVtbl {
        // A live interface pointer starts with its vtable pointer.
        unsafe { &**(self.0 as *mut *const DispatchVtbl) }
    }

    fn create(program: &str) -> Result<Self, String> {
        let name = wide(program);
        let mut clsid = Guid { data1: 0, data2: 0, data3: 0, data4: [0; 8] };
        let status = unsafe { CLSIDFromProgID(name.as_ptr(), &mut clsid) };
        if status < 0 {
            return Err(hresult(&format!("resolving {program}"), status));
        }
        let mut object = null_mut();
        let status = unsafe { CoCreateInstance(&clsid, null_mut(), CLSCTX_SERVER, &IID_IDISPATCH, &mut object) };
        if status < 0 || object.is_null() {
            return Err(hresult(&format!("creating {program}"), status));
        }
        Ok(Self(object))
    }

    fn id(&self, member: &str) -> Result<i32, String> {
        let name = wide(member);
        let names = [name.as_ptr()];
        let mut id = 0;
        let status = unsafe { (self.vtbl().get_ids_of_names)(self.0, &IID_NULL, names.as_ptr(), 1, LOCALE_USER_DEFAULT, &mut id) };
        if status < 0 {
            return Err(hresult(&format!("resolving automation member {member}"), status));
        }
        Ok(id)
    }

    fn invoke_id(&self, member: &str, id: i32, flags: u16, args: &[&str]) -> Result<OwnedVariant, String> {
        let strings = args.iter().rev().map(|arg| Bstr::new(arg)).collect::<Result<Vec<_>, _>>()?;
        // The argument variants borrow the strings; `strings` frees them after the call.
        let mut variants: Vec<Variant> = strings
            .iter()
            .map(|text| Variant { vt: VT_BSTR, reserved: [0; 3], value: [text.0 as usize, 0] })
            .collect();
        let mut params = DispParams { args: variants.as_mut_ptr(), named: null_mut(), count: variants.len() as u32, named_count: 0 };
        if variants.is_empty() {
            params.args = null_mut();
        }
        let mut result = OwnedVariant::empty();
        let mut exception: ExcepInfo = unsafe { std::mem::zeroed() };
        let mut argument_error = 0;
        let status = unsafe {
            (self.vtbl().invoke)(self.0, id, &IID_NULL, LOCALE_USER_DEFAULT, flags, &mut params, &mut result.0, &mut exception, &mut argument_error)
        };
        let description = take_exception_description(status, &mut exception);
        if status < 0 {
            if status == DISP_E_EXCEPTION && !description.trim().is_empty() {
                return Err(format!("{member}: {}", description.trim()));
            }
            return Err(hresult(&format!("invoking automation member {member}"), status));
        }
        Ok(result)
    }

    fn call(&self, method: &str, args: &[&str]) -> Result<OwnedVariant, String> {
        self.invoke_id(method, self.id(method)?, DISPATCH_METHOD, args)
    }

    fn get(&self, property: &str) -> Result<OwnedVariant, String> {
        self.invoke_id(property, self.id(property)?, DISPATCH_PROPERTYGET, &[])
    }

    fn object(&self, method: &str, args: &[&str]) -> Result<Option<Dispatch>, String> {
        self.call(method, args)?.into_dispatch()
    }

    /// Iterates a collection through its `_NewEnum` enumerator.
    fn items(&self) -> Result<Vec<Dispatch>, String> {
        let enumerator = self.invoke_id("_NewEnum", DISPID_NEWENUM, DISPATCH_METHOD | DISPATCH_PROPERTYGET, &[])?;
        let unknown = enumerator.0.value[0] as Raw;
        if !matches!(enumerator.0.vt, VT_UNKNOWN | VT_DISPATCH) || unknown.is_null() {
            return Err("the WMI result set has no enumerator".into());
        }
        let mut raw = null_mut();
        let vtbl = unsafe { &**(unknown as *mut *const DispatchVtbl) };
        let status = unsafe { (vtbl.query_interface)(unknown, &IID_IENUMVARIANT, &mut raw) };
        if status < 0 || raw.is_null() {
            return Err(hresult("opening the WMI result enumerator", status));
        }
        struct Enumerator(Raw);
        impl Drop for Enumerator {
            fn drop(&mut self) {
                unsafe { ((**(self.0 as *mut *const EnumVariantVtbl)).release)(self.0) };
            }
        }
        let enumerator = Enumerator(raw);
        let mut items = Vec::new();
        loop {
            let mut item = OwnedVariant::empty();
            let mut fetched = 0;
            let next = unsafe { (**(enumerator.0 as *mut *const EnumVariantVtbl)).next };
            let status = unsafe { next(enumerator.0, 1, &mut item.0, &mut fetched) };
            if status < 0 {
                return Err(hresult("enumerating WMI processes", status));
            }
            if fetched == 0 {
                break;
            }
            items.push(item.into_dispatch()?.ok_or("the WMI result set returned an empty item")?);
            if status != 0 {
                break;
            }
        }
        Ok(items)
    }
}

/// Initializes a single-threaded apartment for the process's automation calls.
struct Apartment;

impl Apartment {
    fn enter() -> Result<Self, String> {
        let status = unsafe { CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED) };
        if status < 0 {
            return Err(hresult("initializing COM", status));
        }
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub struct ProductionKey(Raw);

impl Drop for ProductionKey {
    fn drop(&mut self) {
        unsafe { RegCloseKey(self.0) };
    }
}

fn registry_status(code: i32, operation: &str, name: &str) -> String {
    format!("Error {code} {operation} {}: {}", error_label(name), os_error(code as u32))
}

const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_PATH_NOT_FOUND: i32 = 3;
const KEY_QUERY_VALUE: u32 = 1;
const KEY_SET_VALUE: u32 = 2;

fn open_key(parent: Raw, path: &str, view: View, writable: bool) -> Result<Option<ProductionKey>, String> {
    let name = wide(path);
    let access = view.access() | KEY_QUERY_VALUE | if writable { KEY_SET_VALUE } else { 0 };
    let mut key = null_mut();
    let status = unsafe { RegOpenKeyExW(parent, name.as_ptr(), 0, access, &mut key) };
    if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
        return Ok(None);
    }
    if status != 0 {
        return Err(registry_status(status, "opening registry key", path));
    }
    Ok(Some(ProductionKey(key)))
}

pub struct ViewKey {
    key: ProductionKey,
    view: View,
}

impl Key for ViewKey {
    fn open_subkey(&mut self, path: &str, writable: bool) -> Result<Option<Self>, String> {
        Ok(open_key(self.key.0, path, self.view, writable)?.map(|key| ViewKey { key, view: self.view }))
    }

    fn query(&mut self, name: &str, data: Option<&mut [u8]>) -> Result<Option<(u32, u32)>, String> {
        let value = wide(name);
        let mut kind = 0;
        let (pointer, mut size) = match data {
            Some(buffer) => (buffer.as_mut_ptr(), u32::try_from(buffer.len()).map_err(|_| "registry buffer is too large")?),
            None => (null_mut(), 0),
        };
        // `size` is the byte length of `pointer`, or zero for a size-only query.
        let status = unsafe { RegQueryValueExW(self.key.0, value.as_ptr(), null_mut(), &mut kind, pointer, &mut size) };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != 0 {
            return Err(registry_status(status, "reading registry value", name));
        }
        Ok(Some((kind, size)))
    }

    fn delete_value(&mut self, name: &str) -> Result<(), String> {
        let value = wide(name);
        let status = unsafe { RegDeleteValueW(self.key.0, value.as_ptr()) };
        if status != 0 && status != ERROR_FILE_NOT_FOUND {
            return Err(registry_status(status, "deleting registry value", name));
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Production {
    apartment: Option<Apartment>,
}

impl Production {
    fn apartment(&mut self) -> Result<(), String> {
        if self.apartment.is_none() {
            self.apartment = Some(Apartment::enter()?);
        }
        Ok(())
    }
}

fn folder(csidl: i32) -> String {
    let mut path = [0u16; 260];
    // SHGFP_TYPE_CURRENT; the buffer holds MAX_PATH units as the API requires.
    let status = unsafe { SHGetFolderPathW(null_mut(), csidl, null_mut(), 0, path.as_mut_ptr()) };
    if status < 0 {
        return String::new();
    }
    let length = path.iter().position(|&unit| unit == 0).unwrap_or(path.len());
    String::from_utf16_lossy(&path[..length])
}

impl Platform for Production {
    type Key = ViewKey;

    fn user_sid(&mut self) -> Result<String, String> {
        current_user_sid()
    }

    fn app_data(&mut self) -> String {
        const CSIDL_APPDATA: i32 = 0x1a;
        folder(CSIDL_APPDATA)
    }

    fn programs(&mut self) -> String {
        const CSIDL_PROGRAMS: i32 = 0x02;
        const CSIDL_FLAG_DONT_VERIFY: i32 = 0x4000;
        folder(CSIDL_PROGRAMS | CSIDL_FLAG_DONT_VERIFY)
    }

    fn processes(&mut self, image_name: &str) -> Result<Vec<ProcessOwner>, String> {
        self.apartment()?;
        let locator = Dispatch::create("WbemScripting.SWbemLocator")?;
        let services = locator.object("ConnectServer", &[".", "root\\cimv2"])?.ok_or("WMI connection failed")?;
        let name = image_name.replace('\\', "\\\\").replace('\'', "\\'");
        let set = services
            .object("ExecQuery", &[&format!("SELECT * FROM Win32_Process WHERE Name = '{name}'")])?
            .ok_or("the WMI process query returned no result set")?;
        let mut owners = Vec::new();
        for process in set.items()? {
            let pid = process.get("ProcessId")?.text()?;
            let pid = pid.parse().map_err(|_| format!("invalid WMI process id {pid}"))?;
            let result = process.object("ExecMethod_", &["GetOwnerSid"])?.ok_or("GetOwnerSid returned no result")?;
            let status = result.get("ReturnValue")?.text()?;
            let sid = result.get("Sid")?.text()?;
            owners.push(ProcessOwner { pid, owner: (status == "0").then_some(sid) });
        }
        Ok(owners)
    }

    fn shortcut_record(&mut self, path: &str) -> Result<ShortcutRecord, String> {
        self.apartment()?;
        let wscript = Dispatch::create("WScript.Shell")?;
        let shortcut = wscript.object("CreateShortcut", &[path])?.ok_or("could not open the shortcut")?;
        let shell = Dispatch::create("Shell.Application")?;
        let parent = directory_name(path).unwrap_or_default();
        let folder = shell.object("Namespace", &[&parent])?.ok_or("could not open the shortcut parent folder")?;
        let item = folder.object("ParseName", &[file_name(path)])?.ok_or("could not read the shortcut property store")?;
        Ok(ShortcutRecord {
            target: shortcut.get("TargetPath")?.text()?,
            working_directory: shortcut.get("WorkingDirectory")?.text()?,
            arguments: shortcut.get("Arguments")?.text()?,
            description: shortcut.get("Description")?.text()?,
            app_user_model_id: item.call("ExtendedProperty", &["System.AppUserModel.ID"])?.text()?,
            toast_clsid: item.call("ExtendedProperty", &["System.AppUserModel.ToastActivatorCLSID"])?.text()?,
        })
    }

    fn is_64bit_os(&mut self) -> Result<bool, String> {
        const IMAGE_FILE_MACHINE_I386: u16 = 0x014c;
        let (mut process, mut native) = (0, 0);
        if unsafe { IsWow64Process2(GetCurrentProcess(), &mut process, &mut native) } == 0 {
            return Err(format!("could not identify the Windows architecture: {}", os_error(unsafe { GetLastError() })));
        }
        Ok(native != IMAGE_FILE_MACHINE_I386)
    }

    fn open_current_user(&mut self, path: &str, view: View, writable: bool) -> Result<Option<ViewKey>, String> {
        const HKEY_CURRENT_USER: Raw = 0x8000_0001_u32 as i32 as isize as Raw;
        Ok(open_key(HKEY_CURRENT_USER, path, view, writable)?.map(|key| ViewKey { key, view }))
    }
}

#[cfg(test)]
mod tests {
    use super::Production;
    use crate::notification::tests::TempDir;
    use crate::notification::Platform;

    // A real shell link read through the production COM adapter; only the file is written.
    #[test]
    fn reads_a_real_shortcut_through_the_shell() {
        let dir = TempDir::new("real-shortcut");
        let path = format!("{}\\Ave fixture.lnk", dir.path);
        let target = format!("{}\\Ave.exe", dir.path);
        let script = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:AVE_LINK); \
            $s.TargetPath = $env:AVE_TARGET; $s.WorkingDirectory = $env:AVE_DIR; $s.Arguments = '--flag \"two words\"'; \
            $s.Description = 'Ave fixture'; $s.Save()";
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script])
            .env("AVE_LINK", &path)
            .env("AVE_TARGET", &target)
            .env("AVE_DIR", &dir.path)
            .status()
            .unwrap();
        assert!(status.success());

        let record = Production::default().shortcut_record(&path).unwrap();
        assert!(record.target.eq_ignore_ascii_case(&target), "{}", record.target);
        assert!(record.working_directory.eq_ignore_ascii_case(&dir.path), "{}", record.working_directory);
        assert_eq!(record.arguments, "--flag \"two words\"");
        assert_eq!(record.description, "Ave fixture");
        assert_eq!(record.app_user_model_id, "");
        assert_eq!(record.toast_clsid, "");
    }

    #[test]
    fn fills_in_deferred_com_exception_description() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use super::{take_exception_description, Bstr, ExcepInfo, DISP_E_EXCEPTION};

        assert_eq!(
            std::mem::size_of::<Option<unsafe extern "system" fn(*mut ExcepInfo) -> i32>>(),
            std::mem::size_of::<*mut std::ffi::c_void>(),
        );

        static CALLS: AtomicUsize = AtomicUsize::new(0);
        unsafe extern "system" fn populate(info: *mut ExcepInfo) -> i32 {
            CALLS.fetch_add(1, Ordering::SeqCst);
            let message = Bstr::new("deferred WMI failure").unwrap();
            let raw = message.0;
            std::mem::forget(message);
            unsafe { (*info).description = raw };
            0
        }
        unsafe extern "system" fn fail(_info: *mut ExcepInfo) -> i32 {
            CALLS.fetch_add(1, Ordering::SeqCst);
            -1
        }

        CALLS.store(0, Ordering::SeqCst);
        let mut info: ExcepInfo = unsafe { std::mem::zeroed() };
        info.deferred_fill_in = Some(populate);
        assert_eq!(take_exception_description(DISP_E_EXCEPTION, &mut info), "deferred WMI failure");
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);
        assert!(info.description.is_null());
        assert!(info.deferred_fill_in.is_none());

        let mut skipped: ExcepInfo = unsafe { std::mem::zeroed() };
        skipped.deferred_fill_in = Some(populate);
        assert_eq!(take_exception_description(0, &mut skipped), "");
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);

        let mut failed: ExcepInfo = unsafe { std::mem::zeroed() };
        failed.deferred_fill_in = Some(fail);
        assert_eq!(take_exception_description(DISP_E_EXCEPTION, &mut failed), "");
        assert_eq!(CALLS.load(Ordering::SeqCst), 2);
    }
}
