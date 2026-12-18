use crate::executable_acl::{
    descriptor_reply, error_reply, open, security as read_security, serve_requests,
};
use crate::{security, windows::*};
use std::fmt::Write;
use std::process::ExitCode;
use std::ptr::null_mut;

const ADMINISTRATORS: &str = "S-1-5-32-544";
const CLAIM_ACCESS: u32 = 0x020A0000;
const OWNER_SECURITY_INFORMATION: u32 = 1;
const OWNER_PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x80000005;

#[link(name = "advapi32")]
unsafe extern "system" {
    fn SetSecurityInfo(
        handle: Raw,
        kind: i32,
        info: u32,
        owner: Raw,
        group: Raw,
        dacl: Raw,
        sacl: Raw,
    ) -> u32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut Raw,
        length: *mut u32,
    ) -> i32;
    fn GetSecurityDescriptorDacl(
        descriptor: Raw,
        present: *mut i32,
        dacl: *mut Raw,
        defaulted: *mut i32,
    ) -> i32;
}

enum ClaimError {
    Windows(u32),
    OwnerChanged,
    #[cfg(feature = "fixture")]
    NotDirectory,
}

impl From<u32> for ClaimError {
    fn from(code: u32) -> Self {
        Self::Windows(code)
    }
}

fn owner(handle: &Handle) -> Result<Vec<u16>, u32> {
    let (_descriptor, owner) = read_security(handle, OWNER_SECURITY_INFORMATION)?;
    security::sid_text(owner)
}

fn directory_claim_dacl(claimant: &[u16]) -> Result<(Local, Raw), u32> {
    let text = c_wide(&ascii(&format!(
        "D:P(A;OICI;FA;;;{})(A;OICI;FA;;;SY)",
        String::from_utf16_lossy(claimant)
    )));
    let mut descriptor = Local(null_mut());
    let (mut present, mut defaulted) = (0, 0);
    let mut dacl = null_mut();
    check(unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text.as_ptr(),
            1,
            &mut descriptor.0,
            null_mut(),
        )
    })?;
    check(unsafe {
        GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut dacl, &mut defaulted)
    })?;
    if present == 0 || dacl.is_null() {
        return Err(1336);
    }
    Ok((descriptor, dacl))
}

fn claim(
    path: &[u16],
    claimant: &[u16],
    administrators: &[u16],
    require_directory: bool,
) -> Result<(), ClaimError> {
    let access = if require_directory {
        0x000E0000
    } else {
        CLAIM_ACCESS
    };
    let handle = open(path, access)?;
    let attributes = tag(handle.raw())?.attributes;
    let directory = is_claim_directory(attributes);
    if require_directory && !directory {
        #[cfg(feature = "fixture")]
        return Err(ClaimError::NotDirectory);
        #[cfg(not(feature = "fixture"))]
        unreachable!();
    }
    let info = checked_claim_info(&owner(&handle)?, administrators, directory)?;
    let user = security::parse_sid(claimant).ok_or_else(last_error)?;
    let (_descriptor, dacl) = if info == OWNER_PROTECTED_DACL_SECURITY_INFORMATION {
        directory_claim_dacl(claimant)?
    } else {
        (Local(null_mut()), null_mut())
    };
    let result =
        unsafe { SetSecurityInfo(handle.raw(), 1, info, user.0, null_mut(), dacl, null_mut()) };
    if result == 0 {
        Ok(())
    } else {
        Err(ClaimError::Windows(result))
    }
}

fn is_claim_directory(attributes: u32) -> bool {
    attributes & (DIRECTORY | REPARSE) == DIRECTORY
}

fn checked_claim_info(
    current: &[u16],
    administrators: &[u16],
    directory: bool,
) -> Result<u32, ClaimError> {
    if current != administrators {
        return Err(ClaimError::OwnerChanged);
    }
    Ok(if directory {
        OWNER_PROTECTED_DACL_SECURITY_INFORMATION
    } else {
        OWNER_SECURITY_INFORMATION
    })
}

fn batch(paths: &[&[u16]]) -> Result<String, ClaimError> {
    let claimant = security::current_user_sid()?;
    let administrators = ascii(ADMINISTRATORS);
    batch_with(
        paths,
        &claimant,
        &administrators,
        |path| owner(&open(path, READ_CONTROL)?),
        |path| claim(path, &claimant, &administrators, false),
    )
}

fn batch_with(
    paths: &[&[u16]],
    claimant: &[u16],
    administrators: &[u16],
    mut read_owner: impl FnMut(&[u16]) -> Result<Vec<u16>, u32>,
    mut claim_owner: impl FnMut(&[u16]) -> Result<(), ClaimError>,
) -> Result<String, ClaimError> {
    let previous = paths
        .iter()
        .map(|path| read_owner(path))
        .collect::<Result<Vec<_>, _>>()?;
    let refused = previous
        .iter()
        .any(|sid| *sid != claimant && *sid != administrators);
    let mut result = String::from(r#"{"value":["#);
    for (index, (path, sid)) in paths.iter().zip(previous).enumerate() {
        let outcome = if sid == claimant {
            "kept"
        } else if sid != administrators {
            "refused"
        } else if refused {
            "unclaimed"
        } else {
            claim_owner(path)?;
            "set"
        };
        if index > 0 {
            result.push(',');
        }
        write!(
            result,
            r#"{{"previousOwner":"{}","outcome":"{outcome}"}}"#,
            decimal_sid(&sid)
        )
        .unwrap();
    }
    result.push_str("]}");
    Ok(result)
}

fn decimal_sid(sid: &[u16]) -> String {
    let sid = String::from_utf16_lossy(sid);
    // The managed reader rendered the full 48-bit identifier authority in decimal.
    let Some(hex_authority) = sid
        .strip_prefix("S-1-0x")
        .or_else(|| sid.strip_prefix("S-1-0X"))
    else {
        return sid;
    };
    let authority_end = hex_authority.find('-').unwrap_or(hex_authority.len());
    let (authority, subauthorities) = hex_authority.split_at(authority_end);
    match u64::from_str_radix(authority, 16) {
        Ok(authority) => format!("S-1-{authority}{subauthorities}"),
        Err(_) => sid,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_dacl_builds_explicit_inheritable_full_control_aces_in_order() {
        let claimant = ascii("S-1-5-21-1-2-3-1001");
        let (_descriptor, dacl) = directory_claim_dacl(&claimant).unwrap();
        for (index, sid) in [claimant, ascii("S-1-5-18")].iter().enumerate() {
            let mut ace: Raw = null_mut();
            // An access-allowed ACE starts with a four-byte header, a mask, and then the SID.
            unsafe {
                assert_ne!(security::GetAce(dacl.cast(), index as u32, &mut ace), 0);
                let ace = ace.cast::<u8>();
                assert_eq!(*ace, 0);
                assert_eq!(*ace.add(1), 0x03);
                assert_eq!(ace.add(4).cast::<u32>().read_unaligned(), 0x001f01ff);
                assert_eq!(&security::sid_text(ace.add(8).cast()).unwrap(), sid);
            }
        }
        let mut extra = null_mut();
        assert_eq!(unsafe { security::GetAce(dacl.cast(), 2, &mut extra) }, 0);
    }
    use std::cell::RefCell;

    #[test]
    fn foreign_owner_prevents_every_write() {
        let admin = ascii(ADMINISTRATORS);
        let user = ascii("S-1-5-21-1-2-3-1001");
        let foreign = ascii("S-1-5-18");
        let owners = [admin.clone(), foreign.clone(), user.clone()];
        let reply = batch_with(
            &[&[0], &[1], &[2]],
            &user,
            &admin,
            |path| Ok(owners[path[0] as usize].clone()),
            |_| panic!("foreign owner must prevent all writes"),
        );
        assert_eq!(
            reply.ok().as_deref(),
            Some(
                r#"{"value":[{"previousOwner":"S-1-5-32-544","outcome":"unclaimed"},{"previousOwner":"S-1-5-18","outcome":"refused"},{"previousOwner":"S-1-5-21-1-2-3-1001","outcome":"kept"}]}"#
            )
        );
    }

    #[test]
    fn owner_change_after_preflight_refuses_the_write() {
        let admin = ascii(ADMINISTRATORS);
        let user = ascii("S-1-5-21-1-2-3-1001");
        let result = batch_with(
            &[&[0]],
            &user,
            &admin,
            |_| Ok(admin.clone()),
            |_| {
                checked_claim_info(&user, &admin, false).map(|_| panic!("write after owner change"))
            },
        );
        assert!(matches!(result, Err(ClaimError::OwnerChanged)));
    }

    #[test]
    fn write_failure_keeps_earlier_write_and_stops_without_success() {
        let admin = ascii(ADMINISTRATORS);
        let user = ascii("S-1-5-21-1-2-3-1001");
        let owners = RefCell::new([admin.clone(), admin.clone(), admin.clone()]);
        let mut attempts = Vec::new();
        let result = batch_with(
            &[&[0], &[1], &[2]],
            &user,
            &admin,
            |path| Ok(owners.borrow()[path[0] as usize].clone()),
            |path| {
                attempts.push(path[0]);
                if path[0] == 1 {
                    return Err(ClaimError::Windows(5));
                }
                owners.borrow_mut()[path[0] as usize] = user.clone();
                Ok(())
            },
        );
        assert!(matches!(result, Err(ClaimError::Windows(5))));
        assert_eq!(attempts, [0, 1]);
        assert_eq!(owners.into_inner(), [user, admin.clone(), admin]);
    }

    #[test]
    fn only_non_reparse_directories_get_a_protected_dacl_write() {
        let admin = ascii(ADMINISTRATORS);
        for (attributes, expected) in [
            (0, 1),
            (REPARSE, 1),
            (DIRECTORY | REPARSE, 1),
            (DIRECTORY, 0x80000005),
        ] {
            assert_eq!(
                checked_claim_info(&admin, &admin, is_claim_directory(attributes)).ok(),
                Some(expected)
            );
        }
    }

    #[test]
    fn reports_large_identifier_authorities_in_decimal() {
        assert_eq!(
            decimal_sid(&ascii("S-1-0x010203040506-7")),
            "S-1-1108152157446-7"
        );
        assert_eq!(decimal_sid(&ascii("S-1-5-32-544")), "S-1-5-32-544");
    }
}

pub fn serve_claim() -> ExitCode {
    if std::env::args_os().len() != 1 {
        return ExitCode::from(2);
    }
    let mut readback = None;
    let mut claimed = false;
    ExitCode::from(serve_requests(|operation, operand| match operation {
        "claim" if !claimed => {
            claimed = true;
            let paths: Vec<_> = operand.split(|unit| *unit == 0).collect();
            if paths.len() > 128 || paths.iter().any(|path| path.is_empty()) {
                return None;
            }
            let result = match batch(&paths) {
                Ok(result) => {
                    readback = Some(
                        paths
                            .into_iter()
                            .map(<[u16]>::to_vec)
                            .collect::<Vec<_>>()
                            .into_iter(),
                    );
                    result
                }
                Err(ClaimError::Windows(code)) => error_reply(code),
                Err(ClaimError::OwnerChanged) => r#"{"ownerChanged":true}"#.into(),
                #[cfg(feature = "fixture")]
                Err(ClaimError::NotDirectory) => unreachable!(),
            };
            Some(result)
        }
        "descriptor" => {
            let expected = readback.as_mut()?.next()?;
            (operand == expected).then(|| descriptor_reply(operand))
        }
        _ => None,
    }))
}

#[cfg(feature = "fixture")]
pub fn fixture_directory(path: &[u16]) -> Result<(), String> {
    let claimant = security::current_user_sid().map_err(|code| code.to_string())?;
    claim(path, &claimant, &ascii(ADMINISTRATORS), true).map_err(|error| match error {
        ClaimError::Windows(code) => std::io::Error::from_raw_os_error(code as i32).to_string(),
        ClaimError::OwnerChanged => "Owner changed during the claim".into(),
        ClaimError::NotDirectory => "Path is not a non-reparse directory".into(),
    })
}
