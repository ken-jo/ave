use crate::directory::hash_bytes;
use crate::windows::{Raw, last_error};
use std::ffi::c_void;
use std::io::{self, Read, Write};
use std::ptr::{null, null_mut};

const MAX_REQUEST_BYTES: usize = 256 * 2;
const MAX_REPLY_BYTES: usize = 4 * 1024 * 1024;
const SYSTEM_STORE: usize = 10;
const CURRENT_USER: u32 = 1 << 16;
const LOCAL_MACHINE: u32 = 2 << 16;
const OPEN_EXISTING: u32 = 0x4000;
const READ_ONLY: u32 = 0x8000;
const CRYPT_E_NOT_FOUND: u32 = 0x80092004;
const ERROR_FILE_NOT_FOUND: u32 = 2;
const ERROR_NO_MORE_FILES: u32 = 18;
const X500_REVERSED: u32 = 3 | 0x02000000;
const BASE64_NO_CRLF: u32 = 1 | 0x40000000;
const LOWERCASE: u32 = 0x100;
const ROOT: &[u16] = &[82, 111, 111, 116, 0];
const CA: &[u16] = &[67, 65, 0];
const STORES: [(u32, &[u16]); 4] = [
    (LOCAL_MACHINE, ROOT),
    (LOCAL_MACHINE, CA),
    (CURRENT_USER, ROOT),
    (CURRENT_USER, CA),
];

#[repr(C)]
struct Blob {
    size: u32,
    bytes: *const u8,
}

#[repr(C)]
struct AlgorithmIdentifier {
    oid: *const u8,
    parameters: Blob,
}

// CERT_INFO prefix through Subject.
#[repr(C)]
struct CertInfo {
    version: u32,
    serial: Blob,
    signature: AlgorithmIdentifier,
    issuer: Blob,
    not_before: [u32; 2],
    not_after: [u32; 2],
    subject: Blob,
}

#[repr(C)]
struct CertContext {
    encoding: u32,
    der: *const u8,
    der_len: u32,
    info: *const CertInfo,
    store: Raw,
}

#[link(name = "crypt32")]
unsafe extern "system" {
    fn CertOpenStore(
        provider: *const u8,
        encoding: u32,
        crypt: usize,
        flags: u32,
        data: *const c_void,
    ) -> Raw;
    fn CertEnumSystemStore(
        location: u32,
        parameter: *const c_void,
        state: *mut c_void,
        callback: unsafe extern "system" fn(
            *const u16,
            u32,
            *const c_void,
            *mut c_void,
            *mut c_void,
        ) -> i32,
    ) -> i32;
    fn CertCloseStore(store: Raw, flags: u32) -> i32;
    fn CertEnumCertificatesInStore(store: Raw, previous: *const CertContext) -> *const CertContext;
    fn CertFreeCertificateContext(cert: *const CertContext) -> i32;
    fn CertNameToStrW(
        encoding: u32,
        name: *const Blob,
        format: u32,
        output: *mut u16,
        size: u32,
    ) -> u32;
    fn CryptBinaryToStringW(
        bytes: *const u8,
        len: u32,
        flags: u32,
        output: *mut u16,
        size: *mut u32,
    ) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LCMapStringW(
        locale: u32,
        flags: u32,
        src: *const u16,
        len: i32,
        dst: *mut u16,
        capacity: i32,
    ) -> i32;
}

struct StorePresence {
    name: &'static [u16],
    found: bool,
}

unsafe extern "system" fn record_store(
    name: *const u16,
    _flags: u32,
    _info: *const c_void,
    _reserved: *mut c_void,
    state: *mut c_void,
) -> i32 {
    let state = unsafe { &mut *state.cast::<StorePresence>() };
    let actual = unsafe { crate::windows::wide_z(name) };
    if actual.len() + 1 == state.name.len()
        && actual
            .iter()
            .zip(state.name)
            .all(|(&a, &b)| u8::try_from(a).is_ok_and(|a| a.eq_ignore_ascii_case(&(b as u8))))
    {
        state.found = true;
    }
    1
}

fn store_is_missing(location: u32, name: &'static [u16]) -> bool {
    // The open error can also name a failed provider input. Verify absence independently.
    let mut state = StorePresence { name, found: false };
    let enumerated = unsafe {
        CertEnumSystemStore(
            location,
            null(),
            (&mut state as *mut StorePresence).cast(),
            record_store,
        )
    };
    enumerated != 0 && !state.found
}

struct Store(Raw);

impl Store {
    fn open(location: u32, name: &'static [u16]) -> Result<Option<Self>, u32> {
        let raw = unsafe {
            CertOpenStore(
                SYSTEM_STORE as _,
                0,
                0,
                location | OPEN_EXISTING | READ_ONLY,
                name.as_ptr().cast(),
            )
        };
        if raw.is_null() {
            return match last_error() {
                ERROR_FILE_NOT_FOUND if store_is_missing(location, name) => Ok(None),
                error => Err(error),
            };
        }
        Ok(Some(Self(raw)))
    }

    fn append(&self, needle: &[u16], output: &mut Vec<u8>) -> Result<(), u32> {
        let mut current = Context(null());
        loop {
            // Enumeration takes ownership of the previous context, even on failure.
            let previous = std::mem::replace(&mut current.0, null());
            current.0 = unsafe { CertEnumCertificatesInStore(self.0, previous) };
            if current.0.is_null() {
                return match last_error() {
                    CRYPT_E_NOT_FOUND | ERROR_NO_MORE_FILES => Ok(()),
                    error => Err(error),
                };
            }
            let cert = unsafe { &*current.0 };
            let subject = format_subject(cert)?;
            if matches_cn(&subject, needle)? {
                append_pem(cert, output)?;
            }
        }
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        unsafe { CertCloseStore(self.0, 0) };
    }
}

struct Context(*const CertContext);

impl Drop for Context {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CertFreeCertificateContext(self.0) };
        }
    }
}

fn format_subject(cert: &CertContext) -> Result<Vec<u16>, u32> {
    let subject = unsafe { &(*cert.info).subject };
    let size = unsafe { CertNameToStrW(cert.encoding, subject, X500_REVERSED, null_mut(), 0) };
    if size == 0 {
        return Err(last_error());
    }
    let mut formatted = vec![0; size as usize];
    let written = unsafe {
        CertNameToStrW(
            cert.encoding,
            subject,
            X500_REVERSED,
            formatted.as_mut_ptr(),
            size,
        )
    };
    if written != size {
        return Err(last_error());
    }
    formatted.pop();
    Ok(formatted)
}

fn is_whitespace(unit: u16) -> bool {
    matches!(unit, 0x0009..=0x000d | 0x0020 | 0x0085 | 0x00a0 | 0x1680 | 0x2000..=0x200a
        | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000)
}

fn lower_invariant(value: &[u16]) -> Result<Vec<u16>, u32> {
    if value.is_empty() {
        return Ok(Vec::new());
    }
    const INVARIANT_LOCALE: u32 = 0x007f;
    let len = value.len() as i32;
    let size = unsafe {
        LCMapStringW(
            INVARIANT_LOCALE,
            LOWERCASE,
            value.as_ptr(),
            len,
            null_mut(),
            0,
        )
    };
    if size == 0 {
        return Err(last_error());
    }
    let mut folded = vec![0; size as usize];
    let written = unsafe {
        LCMapStringW(
            INVARIANT_LOCALE,
            LOWERCASE,
            value.as_ptr(),
            len,
            folded.as_mut_ptr(),
            size,
        )
    };
    if written != size {
        return Err(last_error());
    }
    Ok(folded)
}

fn matches_cn(subject: &[u16], needle: &[u16]) -> Result<bool, u32> {
    for component in subject.split(|&unit| unit == 44) {
        let start = component
            .iter()
            .position(|&unit| !is_whitespace(unit))
            .unwrap_or(component.len());
        let end = component
            .iter()
            .rposition(|&unit| !is_whitespace(unit))
            .map_or(start, |index| index + 1);
        if let [67 | 99, 78 | 110, 61, value @ ..] = &component[start..end]
            && lower_invariant(value)?
                .windows(needle.len())
                .any(|window| window == needle)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn append_pem(cert: &CertContext, output: &mut Vec<u8>) -> Result<(), u32> {
    const BEGIN: &[u8] = b"-----BEGIN CERTIFICATE-----\r\n";
    const END: &[u8] = b"-----END CERTIFICATE-----\r\n";
    let mut size = 0;
    if unsafe {
        CryptBinaryToStringW(
            cert.der,
            cert.der_len,
            BASE64_NO_CRLF,
            null_mut(),
            &mut size,
        )
    } == 0
    {
        return Err(last_error());
    }
    let chars = (size - 1) as usize;
    let bytes = BEGIN.len() + chars + chars.div_ceil(76) * 2 + END.len();
    if bytes > MAX_REPLY_BYTES - output.len() {
        return Err(0);
    }
    let mut base64 = vec![0; size as usize];
    if unsafe {
        CryptBinaryToStringW(
            cert.der,
            cert.der_len,
            BASE64_NO_CRLF,
            base64.as_mut_ptr(),
            &mut size,
        )
    } == 0
    {
        return Err(last_error());
    }
    output.extend_from_slice(BEGIN);
    for line in base64[..chars].chunks(76) {
        output.extend(line.iter().map(|&unit| unit as u8));
        output.extend_from_slice(b"\r\n");
    }
    output.extend_from_slice(END);
    Ok(())
}

fn read_reply(request: &[u16]) -> Result<Vec<u8>, u32> {
    let mut output = Vec::new();
    if !request.iter().all(|&unit| is_whitespace(unit)) {
        let needle = lower_invariant(request)?;
        for (location, name) in STORES {
            if let Some(store) = Store::open(location, name)? {
                store.append(&needle, &mut output)?;
            }
        }
    }
    Ok(output)
}

pub fn run() -> u8 {
    let mut request = Vec::new();
    if io::stdin()
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_to_end(&mut request)
        .is_err()
    {
        return 2;
    }
    let (output, receipt) = match lookup(&request) {
        Ok(reply) => reply,
        Err(status) => return status,
    };
    let mut stdout = io::stdout().lock();
    if stdout
        .write_all(&output)
        .and_then(|()| stdout.flush())
        .is_err()
        || io::stderr().lock().write_all(receipt.as_bytes()).is_err()
    {
        return 3;
    }
    0
}

pub fn lookup(request: &[u8]) -> Result<(Vec<u8>, String), u8> {
    if request.len() > MAX_REQUEST_BYTES || !request.len().is_multiple_of(2) {
        return Err(2);
    }
    let request: Vec<u16> = request
        .chunks_exact(2)
        .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
        .collect();
    let Ok(output) = read_reply(&request) else {
        return Err(4);
    };
    let Some(hash) = hash_bytes(&output) else {
        return Err(4);
    };
    let digest: String = hash.iter().map(|byte| format!("{byte:02x}")).collect();
    let receipt = format!("CA1 {} {}\n", output.len(), digest);
    Ok((output, receipt))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURES: &str = include_str!("../../../src/__tests__/support/corp-ca-fixtures.ts");
    const MEMORY_STORE: usize = 2;
    const ADD_ALWAYS: u32 = 4;
    const ARCHIVED_PROPERTY: u32 = 19;

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptStringToBinaryW(
            text: *const u16,
            len: u32,
            flags: u32,
            bytes: *mut u8,
            size: *mut u32,
            skipped: *mut u32,
            format: *mut u32,
        ) -> i32;
        fn CertAddEncodedCertificateToStore(
            store: Raw,
            encoding: u32,
            der: *const u8,
            len: u32,
            disposition: u32,
            cert: *mut *const CertContext,
        ) -> i32;
        fn CertSetCertificateContextProperty(
            cert: *const CertContext,
            property: u32,
            flags: u32,
            value: *const c_void,
        ) -> i32;
    }

    fn fixture(name: &str) -> (Vec<u8>, Vec<u8>) {
        let (_, tail) = FIXTURES
            .split_once(&format!("const {name} = \x60"))
            .unwrap();
        let pem = tail
            .split_once('\x60')
            .unwrap()
            .0
            .lines()
            .collect::<Vec<_>>()
            .join("\r\n")
            + "\r\n";
        let text: Vec<_> = pem.encode_utf16().collect();
        let mut size = text.len() as u32;
        let mut der = vec![0; size as usize];
        assert_ne!(
            unsafe {
                CryptStringToBinaryW(
                    text.as_ptr(),
                    text.len() as u32,
                    0,
                    der.as_mut_ptr(),
                    &mut size,
                    null_mut(),
                    null_mut(),
                )
            },
            0
        );
        der.truncate(size as usize);
        let base64 = pem
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect::<String>();
        let mut wrapped = b"-----BEGIN CERTIFICATE-----\r\n".to_vec();
        for line in base64.as_bytes().chunks(76) {
            wrapped.extend_from_slice(line);
            wrapped.extend_from_slice(b"\r\n");
        }
        wrapped.extend_from_slice(b"-----END CERTIFICATE-----\r\n");
        (der, wrapped)
    }

    fn memory_store(entries: &[(&[u8], bool)]) -> Store {
        let store = Store(unsafe { CertOpenStore(MEMORY_STORE as _, 0, 0, 0, null()) });
        assert!(!store.0.is_null());
        for &(der, archived) in entries {
            let mut context = Context(null());
            assert_ne!(
                unsafe {
                    CertAddEncodedCertificateToStore(
                        store.0,
                        1,
                        der.as_ptr(),
                        der.len() as u32,
                        ADD_ALWAYS,
                        &mut context.0,
                    )
                },
                0
            );
            if archived {
                let empty = Blob {
                    size: 0,
                    bytes: null(),
                };
                assert_ne!(
                    unsafe {
                        CertSetCertificateContextProperty(
                            context.0,
                            ARCHIVED_PROPERTY,
                            0,
                            (&empty as *const Blob).cast(),
                        )
                    },
                    0
                );
            }
        }
        store
    }

    fn fold(value: &str) -> Vec<u16> {
        lower_invariant(&value.encode_utf16().collect::<Vec<_>>()).unwrap()
    }

    #[test]
    fn filters_literal_comma_components_with_invariant_casing() {
        let subject: Vec<_> = "CN=,\u{85}cN=\"\u{c9}toile,aft\", O=ONLY, CN=Next*"
            .encode_utf16()
            .collect();
        for (query, expected) in [
            ("\u{e9}TOILE", true),
            ("aft", false),
            ("only", false),
            ("Next*", true),
            ("?", false),
        ] {
            assert_eq!(matches_cn(&subject, &fold(query)), Ok(expected), "{query}");
        }
    }

    #[test]
    fn enumerates_memory_stores_in_order_including_duplicate_der() {
        let (first, first_pem) = fixture("CORP_CA_PEM");
        let (second, second_pem) = fixture("CORP_CA_G2_PEM");
        let (org_only, _) = fixture("ORG_ONLY_PEM");
        let stores = [
            Some(memory_store(&[(&first, false)])),
            None,
            Some(memory_store(&[(&org_only, false), (&second, false)])),
            Some(memory_store(&[(&first, false), (&second, true)])),
        ];
        let mut output = Vec::new();
        for store in stores.iter().flatten() {
            store
                .append(&fold("Corporate Root CA"), &mut output)
                .unwrap();
        }
        assert_eq!(
            output,
            [first_pem.as_slice(), &second_pem, &first_pem].concat()
        );
    }

    #[test]
    fn refuses_to_append_a_certificate_past_the_reply_ceiling() {
        let (der, pem) = fixture("CORP_CA_PEM");
        let store = memory_store(&[(&der, false)]);
        let needle = fold("Corporate Root CA");
        let mut output = vec![0; MAX_REPLY_BYTES - pem.len()];
        store.append(&needle, &mut output).unwrap();
        assert_eq!(output.len(), MAX_REPLY_BYTES);
        assert!(store.append(&needle, &mut output).is_err());
        assert_eq!(output.len(), MAX_REPLY_BYTES);
    }
}
