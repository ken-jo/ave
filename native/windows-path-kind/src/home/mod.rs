mod admission;
pub(crate) mod append;
#[allow(dead_code)]
pub(crate) mod archive;
#[allow(dead_code)]
pub(crate) mod artifact;
pub(crate) mod boot;
mod boundary;
mod archive_publish;
mod checkpoint_retirement;
mod session_delete;
pub(crate) mod configuration;
mod descriptor;
mod handles;
mod identity;
mod inheritance;
pub(crate) mod journal;
mod managed;
pub(crate) mod offpath;
#[cfg(test)]
mod owned_tests;
#[allow(dead_code)]
pub(crate) mod profile;
pub(crate) mod protocol;
mod recovery;
pub(crate) mod replace;
mod root;
mod stage;
#[allow(dead_code)]
pub(crate) mod search_index;
#[allow(dead_code)]
pub(crate) mod session_catalog;
#[cfg(test)]
mod tests;
mod walk;

fn aligned(bytes: &[u8]) -> Vec<u32> {
    bytes
        .chunks(4)
        .map(|chunk| {
            let mut word = [0; 4];
            word[..chunk.len()].copy_from_slice(chunk);
            u32::from_le_bytes(word)
        })
        .collect()
}

#[cfg(feature = "fixture")]
pub(crate) fn fixture(args: &[Vec<u16>]) -> u8 {
    use crate::windows::{diagnose, emit};
    match fixture_output(args) {
        Ok(output) => {
            if emit(&output).is_ok() {
                0
            } else {
                3
            }
        }
        Err(error) => {
            diagnose(&error.to_string());
            2
        }
    }
}

#[cfg(feature = "fixture")]
fn fixture_output(args: &[Vec<u16>]) -> handles::Result<String> {
    use crate::windows::{eq, hex};
    use descriptor::Dacl;
    use root::Root;
    use std::os::windows::ffi::OsStrExt;

    let user =
        identity::Identity::current().map_err(handles::Error::system("Token is unverified"))?;
    let token = format!(
        r#""sid":"{}","administrator":{},"elevated":{}"#,
        String::from_utf16_lossy(&user.sid_text),
        user.administrator,
        user.elevation()
            .map_or_else(|_| "null".into(), |value| value.to_string())
    );
    if matches!(args, [mode] if eq(mode, "identity")) {
        return Ok(format!("{{{token}}}"));
    }
    let [mode, target, options @ ..] = args else {
        return Err("Expected identity, inspect PATH or repair PATH".into());
    };
    let repair = eq(mode, "repair");
    if !repair && !eq(mode, "inspect") {
        return Err("Unknown home fixture mode".into());
    }
    let fault = match options {
        [] => recovery::Fault::None,
        [option] if repair && eq(option, "simulate-unlanded-write") => {
            recovery::Fault::UnlandedRootWrite
        }
        _ => return Err("Unknown home fixture option".into()),
    };
    let scratch = std::env::var_os("AVE_TEST_TMP_ROOT").ok_or("AVE_TEST_TMP_ROOT is required")?;
    let scratch = admission::full_path(&scratch.encode_wide().collect::<Vec<_>>())?;
    let path = admission::full_path(target)?;
    let containment = admission::FixtureContainment::check(&scratch, &path, r"\home-primitives-")?;
    let (home, removed) = admission::open(&path, &user, repair, &containment, fault)?;
    let (raw, snapshot) = admission::read(&home)?;
    let class = match Root::classify(&snapshot, &user.sid) {
        Root::Refused => "refused",
        Root::Strict => "strict",
        Root::Protected { .. } => "protected",
        Root::Legacy { .. } => "legacy",
    };
    let nullable_hex = |bytes: Option<&[u8]>| {
        bytes.map_or_else(
            || "null".into(),
            |bytes| format!("\"{}\"", hex(bytes.iter().copied())),
        )
    };
    let acl = match snapshot.dacl {
        Dacl::Absent => "absent",
        Dacl::Null => "null",
        Dacl::Present(_) => "present",
    };
    let key = admission::identity_key(admission::identity(&home)?);
    let removed = removed.map_or_else(|| "null".into(), |removed| removed.to_string());
    Ok(format!(
        concat!(
            "{{{},\"identity\":\"{}\",\"class\":\"{}\",\"removed\":{},",
            "\"owner\":{},\"group\":{},\"control\":{},\"daclState\":\"{}\",\"acl\":{}}}"
        ),
        token,
        key,
        class,
        removed,
        nullable_hex(snapshot.owner.as_deref()),
        nullable_hex(snapshot.group.as_deref()),
        snapshot.control,
        acl,
        nullable_hex(raw.raw_dacl())
    ))
}
