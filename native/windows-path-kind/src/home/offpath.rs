use super::{
    admission::{full_path, parent_matches},
    boundary,
    descriptor::{DACL_PROTECTED, Dacl},
    handles::*,
    identity::Identity,
    managed::configuration_acl,
    protocol::quote,
    recovery::{self, Fault},
    root::{ADMINISTRATORS, private_acl},
    walk::{self, Counts},
};
use crate::{pin, windows::*};

const WIRE: &str = r#"[1,"#;
const OPEN_IF: u32 = 3;
const BACKUP_SEMANTICS: u32 = 0x02000000;

struct Request<'a> {
    operation: &'a str,
    path: Vec<u16>,
    paths: Vec<Vec<u16>>,
    budget: i32,
    start: u32,
    claim: Option<usize>,
}

fn path(token: &str) -> Option<Vec<u16>> {
    let text = token.strip_prefix('"')?.strip_suffix('"')?;
    if text.len() % 4 != 0 || text.len() / 4 > 32767 {
        return None;
    }
    Some(
        decode_hex(&ascii(text), text.len() / 2)?
            .chunks_exact(2)
            .map(|bytes| u16::from_le_bytes([bytes[0], bytes[1]]))
            .collect(),
    )
}

fn parse(input: &str) -> Option<Request<'_>> {
    let (fields, paths) = input
        .strip_prefix(WIRE)?
        .strip_suffix("]]")?
        .split_once(",[")?;
    let mut fields = fields.split(',');
    let operation = fields.next()?.strip_prefix('"')?.strip_suffix('"')?;
    let path = path(fields.next()?)?;
    let budget = fields.next()?.parse().ok()?;
    let start = fields.next()?.parse().ok()?;
    let claim = match fields.next()? {
        "null" => None,
        index => Some(index.parse().ok()?),
    };
    if fields.next().is_some() {
        return None;
    }
    let paths = if paths.is_empty() {
        vec![]
    } else {
        paths.split(',').map(self::path).collect::<Option<_>>()?
    };
    Some(Request {
        operation,
        path,
        paths,
        budget,
        start,
        claim,
    })
}

pub(crate) fn run(args: &[Vec<u16>]) -> u8 {
    if !args.is_empty() {
        return 2;
    }
    let mut bytes = Vec::new();
    let mut buffer = [0; 8192];
    loop {
        match read(input(), &mut buffer) {
            Ok(0) | Err(109) => break,
            Ok(count) if bytes.len() + count <= 1024 * 1024 => {
                bytes.extend_from_slice(&buffer[..count]);
            }
            _ => return 2,
        }
    }
    let Some(mut request) = std::str::from_utf8(&bytes).ok().and_then(parse) else {
        return 2;
    };
    let result = match request.operation {
        "remove-item" if request.budget == 0 && request.start == 0 && request.claim.is_none() => {
            remove_home_item(&request.path, &request.paths).map(|()| r#"["removed"]"#.to_owned())
        }
        "repair-item" if request.start == 0 && request.claim.is_none() => inherit(&request),
        "repair-inheritance" | "scan-inheritance"
            if request.paths.is_empty() && request.start == 0 && request.claim.is_none() =>
        {
            inherit(&request)
        }
        "protect-directories"
            if request.start < (1 << 30)
                && request
                    .paths
                    .first()
                    .is_none_or(|path| path == &request.path)
                && request
                    .claim
                    .is_none_or(|index| index < request.paths.len()) =>
        {
            directories(&request, None)
        }
        "prepare-terminal"
            if request.start < (1 << 30)
                && request.claim.is_none()
                && request.paths.len() == 3
                && request.paths[0] == request.path =>
        {
            let encoded_nonce = request.paths.pop().unwrap();
            let Ok(nonce) = String::from_utf16(&encoded_nonce) else {
                return 2;
            };
            if nonce.len() != 64
                || !nonce
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            {
                return 2;
            }
            directories(&request, Some(nonce.as_bytes()))
        }
        _ => return 2,
    };
    let row = result.unwrap_or_else(|error| {
        let mut row = format!(r#"["{}","#, error.category.text());
        quote(&mut row, error.to_string().encode_utf16());
        row.push(']');
        row
    });
    let reply = format!(
        "[1,\"{}\",{row},\"complete\"]{STDOUT_LINE_ENDING}",
        request.operation
    );
    if write_all(unsafe { GetStdHandle(STDOUT) }, reply.as_bytes()).is_err() {
        return 3;
    }
    0
}

fn open_legacy_home(
    path: &[u16],
    creation: &Creation,
    create: bool,
    read_only: bool,
) -> Result<Option<Handle>> {
    let parts = pin::components(path).ok_or("Directory path is invalid")?;
    let [.., parent, home] = parts.as_slice() else {
        return Err("Directory path is invalid".into());
    };
    let parent_handle = open_absolute(parent, 0x00100001, SHARE_ALL, BACKUP_SEMANTICS)
        .map_err(Error::system("Directory parent handle could not be opened"))?;
    let options = HomeOpen {
        access: if read_only { READ_ONLY } else { MUTABLE },
        share: if read_only { SHARE_ALL } else { PINNED_SHARE },
        disposition: if create { OPEN_IF } else { OPEN },
        directory: true,
        no_reparse: true,
    };
    creation.relative(
        &options,
        &parent_handle,
        pin::child_name(parent, home),
        true,
        "Directory permission handle could not be opened",
    )
}

fn directories(request: &Request, nonce: Option<&[u8]>) -> Result<String> {
    let mut out = String::from(r#"["directories","#);
    if request.paths.is_empty() {
        out.push_str("[]]");
        return Ok(out);
    }
    let user = Identity::current().map_err(Error::system("Windows identity is unavailable"))?;
    let creation = Creation::new(&user.sid)?;
    let mut rows = String::from("[");
    let root = (|| {
        let home = open_legacy_home(&full_path(&request.path)?, &creation, true, false)?
            .ok_or("Directory does not exist")?;
        let safe = root_safe(&home, &user)?;
        if safe {
            let workspace = walk::workspace(&home, &creation, &user.sid)?;
            let stale = walk::scan_home(&home, &creation, &user.sid, request.budget, request.start);
            rows.push_str(&format!(
                r#"[0,"root","{workspace}",{}]"#,
                ordered_scan_row(stale)
            ));
        } else {
            rows.push_str(r#"[0,"unverified-root"]"#);
        }
        Ok((home, safe))
    })();
    let mut refused = match &root {
        Ok((_, safe)) => !safe,
        Err(error) => {
            directory_error(&mut rows, 0, error);
            true
        }
    };
    for (index, path) in request.paths.iter().enumerate().skip(1) {
        rows.push(',');
        if refused {
            rows.push_str(&format!(r#"[{index},"enclosed"]"#));
            continue;
        }
        let Ok((home, _)) = &root else { unreachable!() };
        let child = (|| {
            if !parent_matches(home, path, &creation)? {
                return Err("Directory is outside the pinned home".into());
            }
            let path = full_path(path)?;
            let leaf = path.rsplit(|unit| *unit == 92).next().unwrap_or_default();
            let name =
                String::from_utf16(leaf).map_err(|_| Error::from("Directory leaf is invalid"))?;
            let claim = (!user.administrator && request.claim == Some(index))
                .then(|| claim_runtime(home, &creation, &user, &name))
                .transpose()
                .map_err(|mut error| {
                    error.category = Category::OwnerClaim;
                    error
                })?
                .flatten();
            let (outcome, directory) =
                boundary::transaction_with_live(home, &name, &creation, &user, Fault::None, claim)?;
            if let Some(nonce) = nonce {
                boundary::write_terminal_nonce(&directory, &creation, &user, nonce)?;
            }
            Ok(outcome)
        })();
        match child {
            Ok(outcome) => {
                let skipped = outcome
                    .skipped_links
                    .map_or("null".into(), |count| count.to_string());
                rows.push_str(&format!(r#"[{index},"boundary",{skipped},["#));
                for (warning_index, warning) in outcome.warnings.into_iter().enumerate() {
                    if warning_index > 0 {
                        rows.push(',');
                    }
                    let suffix = warning.error.as_ref().map(|error| format!(": {error}"));
                    let separator = (!matches!(request.path.last(), Some(47 | 92))).then_some(92);
                    quote(
                        &mut rows,
                        warning
                            .prefix
                            .encode_utf16()
                            .chain(request.path.iter().copied())
                            .chain(separator)
                            .chain(warning.name.encode_utf16())
                            .chain(suffix.as_deref().unwrap_or_default().encode_utf16()),
                    );
                }
                rows.push_str("]]");
            }
            Err(error) => {
                refused = true;
                directory_error(&mut rows, index, &error);
            }
        }
    }
    rows.push(']');
    out.push_str(&rows);
    out.push(']');
    Ok(out)
}

fn directory_error(out: &mut String, index: usize, error: &Error) {
    out.push_str(&format!(
        r#"[{index},"refused","{}","#,
        error.category.text()
    ));
    quote(out, error.to_string().encode_utf16());
    out.push(']');
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn SetSecurityInfo(
        file: Raw,
        kind: u32,
        info: u32,
        owner: Raw,
        group: Raw,
        dacl: Raw,
        sacl: Raw,
    ) -> u32;
}

fn claim_runtime(
    home: &Handle,
    creation: &Creation,
    user: &Identity,
    name: &str,
) -> Result<Option<Handle>> {
    if name != "subscription-runtimes" {
        return Err("Runtime ownership claim boundary is invalid".into());
    }
    let Some(handle) = recovery::open(creation, home, &ascii(name), OPEN, true, true, true)? else {
        return Ok(None);
    };
    let (_, raw) = read_descriptor(&handle)?;
    match raw.owner.as_deref() {
        Some(sid) if sid == user.sid => return Ok(Some(handle)),
        Some(ADMINISTRATORS) => {}
        _ => return Err("Directory is owned by another account".into()),
    }
    let mut owner = super::aligned(&user.sid);
    let bytes = private_acl(&user.sid)
        .serialize()
        .ok_or("Private directory DACL is invalid")?;
    let mut dacl = super::aligned(&bytes);
    let status = unsafe {
        SetSecurityInfo(
            handle.raw(),
            1,
            0x80000005,
            owner.as_mut_ptr().cast(),
            std::ptr::null_mut(),
            dacl.as_mut_ptr().cast(),
            std::ptr::null_mut(),
        )
    };
    if status != 0 {
        return Err(Error::system("Runtime ownership claim failed")(status));
    }
    let (_, raw) = read_descriptor(&handle)?;
    if raw.owner.as_deref() != Some(&user.sid)
        || raw.control & DACL_PROTECTED == 0
        || !matches!(raw.dacl, Dacl::Present(acl) if configuration_acl(&acl, &user.sid, false) == Some(true))
    {
        return Err("Runtime ownership claim protection is unverified".into());
    }
    Ok(Some(handle))
}

fn root_safe(home: &Handle, user: &Identity) -> Result<bool> {
    let (_, raw) = read_descriptor(home)?;
    let owned = raw.owner.as_deref() == Some(&user.sid)
        || (user.administrator && raw.owner.as_deref() == Some(ADMINISTRATORS));
    let Dacl::Present(acl) = raw.dacl else {
        return Ok(false);
    };
    Ok(owned
        && raw.control & DACL_PROTECTED != 0
        && configuration_acl(&acl, &user.sid, true).ok_or("Directory security is invalid")?)
}

fn inherit(request: &Request) -> Result<String> {
    let user = Identity::current().map_err(Error::system("Windows identity is unavailable"))?;
    let creation = Creation::new(&user.sid)?;
    let scan = request.operation == "scan-inheritance";
    let home = open_legacy_home(&full_path(&request.path)?, &creation, false, scan)?
        .ok_or("Ave folder could not be opened")?;
    if scan {
        // The finish scan has a process deadline and no practical walk deadline.
        let result = walk::scan_home(&home, &creation, &user.sid, i32::MAX, 0);
        return Ok(format!(r#"["scanned",{}]"#, ordered_scan_row(result)));
    }
    if !root_safe(&home, &user)? {
        return Err(Error::classified(
            Category::ReadBack,
            "Repair home protection is unverified",
        ));
    }
    if request.operation == "repair-item" {
        let result =
            walk::repair_item(&home, &creation, &user.sid, &request.paths, request.budget)?;
        return Ok(format!(r#"["repaired-item",{}]"#, repair_row(&result)));
    }
    let result = walk::repair_home(&home, &creation, &user.sid, request.budget);
    let after = walk::scan_home(&home, &creation, &user.sid, request.budget, 0);
    let mut stopped = "null".to_owned();
    if let Some(path) = &result.stopped_at {
        stopped.clear();
        quote(&mut stopped, path.iter().copied());
    }
    Ok(format!(
        r#"["repaired-home",{},{},{},{},{}]"#,
        repair_row(&result),
        ordered_scan_row(after),
        paths_row(&result.denied),
        paths_row(&result.failed),
        stopped,
    ))
}

fn repair_row(counts: &Counts) -> String {
    format!(
        "[{},{},{}]",
        counts.rewritten, counts.left, counts.unfinished
    )
}

// Keep the traversal and sample cutoff intact. Publish the sample in a
// component order that the reply decoder can verify without the system case table.
fn ordered_scan_row(mut counts: Counts) -> String {
    fn fold(unit: &u16) -> u16 {
        match unit {
            97..=122 => unit - 32,
            _ => *unit,
        }
    }
    counts.paths.sort_by(|left, right| {
        let left = left.split(|unit| *unit == u16::from(b'/'));
        let right = right.split(|unit| *unit == u16::from(b'/'));
        for (a, b) in left.clone().zip(right.clone()) {
            let order = a
                .iter()
                .map(fold)
                .cmp(b.iter().map(fold))
                .then_with(|| a.cmp(b));
            if !order.is_eq() {
                return order;
            }
        }
        left.count().cmp(&right.count())
    });
    scan_row(&counts)
}

fn scan_row(counts: &Counts) -> String {
    format!(
        "[{},{},{},{}]",
        counts.stale,
        counts.stop,
        counts.writes,
        paths_row(&counts.paths)
    )
}

fn paths_row(paths: &[Vec<u16>]) -> String {
    let mut json = String::from("[");
    for (index, path) in paths.iter().enumerate() {
        if index > 0 {
            json.push(',');
        }
        quote(&mut json, path.iter().copied());
    }
    json.push(']');
    json
}

fn remove_home_item(anchor: &[u16], segments: &[Vec<u16>]) -> Result<()> {
    let Some((item, directories)) = segments.split_last() else {
        return Err("Item path is invalid".into());
    };
    if anchor.contains(&0) {
        return Err("Directory path is invalid".into());
    }
    let parts = pin::components(anchor).ok_or("Directory path is invalid")?;
    let [root, ancestors @ .., home] = parts.as_slice() else {
        return Err("Directory path is invalid".into());
    };
    let user = Identity::current().map_err(Error::system("Windows identity is unavailable"))?;
    let creation = Creation::new(&user.sid)?;
    let root_handle = open_root(root, SYNCHRONIZE | READ_ATTRIBUTES | TRAVERSE, SHARE_ALL)
        .map_err(Error::system("Directory parent handle could not be opened"))?;
    super::admission::directory(&root_handle)?;
    let mut held = vec![root_handle];
    let mut above = root;
    for (index, ancestor) in ancestors.iter().enumerate() {
        let options = HomeOpen {
            access: if index + 1 == ancestors.len() {
                0x00100081
            } else {
                SYNCHRONIZE | READ_ATTRIBUTES | TRAVERSE
            },
            share: SHARE_ALL,
            disposition: OPEN,
            directory: true,
            no_reparse: true,
        };
        let next = creation
            .relative(
                &options,
                held.last().unwrap(),
                pin::child_name(above, ancestor),
                false,
                "Directory parent handle could not be opened",
            )?
            .ok_or("Directory parent handle could not be opened")?;
        held.push(next);
        above = ancestor;
    }
    let Some(home) = recovery::open(
        &creation,
        held.last().unwrap(),
        pin::child_name(above, home),
        OPEN,
        true,
        true,
        true,
    )?
    else {
        return Err("Directory does not exist".into());
    };
    held.push(home);
    for segment in directories {
        let Some(next) = recovery::open(
            &creation,
            held.last().unwrap(),
            segment,
            OPEN,
            true,
            true,
            false,
        )?
        else {
            return Ok(());
        };
        held.push(next);
    }
    let Some(item) = recovery::open(
        &creation,
        held.last().unwrap(),
        item,
        OPEN,
        false,
        false,
        false,
    )?
    else {
        return Ok(());
    };
    if !recovery::delete_tree(&creation, &item, Fault::None)? {
        return Err("Item removal failed".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::faults::{move_fixture_entry, remove_fixture_directory};
    use std::os::windows::ffi::OsStrExt;

    #[test]
    fn scan_findings_use_component_order_on_the_wire() {
        let counts = Counts {
            stale: 7,
            paths: ["\u{03a9}", "B", "a/Z", "A", "a-b", "\u{00b5}", "a"]
                .map(|path| path.encode_utf16().collect())
                .into(),
            ..Counts::default()
        };
        assert_eq!(
            ordered_scan_row(counts),
            r#"[7,0,false,["A","a","a/Z","a-b","B","\u00b5","\u03a9"]]"#
        );
    }

    #[test]
    fn terminal_nonce_is_written_under_a_pinned_directory() -> std::io::Result<()> {
        let scratch = std::env::var_os("AVE_TEST_TMP_ROOT")
            .map_or_else(std::env::temp_dir, std::path::PathBuf::from);
        let fixture = scratch.join(format!("terminal-{}", recovery::unique_suffix().unwrap()));
        std::fs::create_dir(&fixture)?;
        let entry = fixture.join("terminal");
        let renamed = fixture.join("renamed");
        let user = Identity::current().unwrap();
        let creation = Creation::new(&user.sid).unwrap();
        let home_path = fixture.as_os_str().encode_wide().collect::<Vec<_>>();
        let parent = open_legacy_home(&home_path, &creation, false, false)
            .unwrap()
            .unwrap();
        boundary::transaction(&parent, "terminal", &creation, &user, Fault::None).unwrap();

        move_fixture_entry(&entry, &renamed)?;
        move_fixture_entry(&renamed, &entry)?;
        let (_, directory) = boundary::transaction_with_live(
            &parent,
            "terminal",
            &creation,
            &user,
            Fault::None,
            None,
        )
        .unwrap();
        let source = entry.clone();
        let target = renamed.clone();
        let attempt = std::thread::spawn(move || move_fixture_entry(&source, &target))
            .join()
            .unwrap();
        assert_eq!(attempt.unwrap_err().raw_os_error(), Some(32));
        let nonce = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        boundary::write_terminal_nonce(&directory, &creation, &user, nonce).unwrap();
        drop(directory);

        move_fixture_entry(&entry, &renamed)?;
        assert_eq!(
            std::fs::read(renamed.join(boundary::TERMINAL_NONCE_FILE))?,
            nonce
        );
        drop(parent);
        remove_home_item(&home_path, &[ascii("renamed")]).unwrap();
        remove_fixture_directory(&fixture)
    }

    #[test]
    fn removal_holds_the_opened_entry_until_disposition() -> std::io::Result<()> {
        let scratch = std::path::PathBuf::from(
            std::env::var_os("AVE_TEST_TMP_ROOT")
                .unwrap_or_else(|| std::env::temp_dir().into_os_string()),
        );
        assert!(scratch.is_absolute());
        let fixture = scratch.join(format!("removal-{}", recovery::unique_suffix().unwrap()));
        std::fs::create_dir(&fixture)?;
        let entry = fixture.join("entry");
        let renamed = fixture.join("renamed");
        std::fs::write(&entry, b"fixture")?;

        move_fixture_entry(&entry, &renamed)?;
        move_fixture_entry(&renamed, &entry)?;
        let user = Identity::current().unwrap();
        let creation = Creation::new(&user.sid).unwrap();
        let home_path = fixture.as_os_str().encode_wide().collect::<Vec<_>>();
        let parent = open_legacy_home(&home_path, &creation, false, false)
            .unwrap()
            .unwrap();
        let handle = recovery::open(
            &creation,
            &parent,
            &ascii("entry"),
            OPEN,
            false,
            false,
            false,
        )
        .unwrap()
        .unwrap();
        let source = entry.clone();
        let target = renamed.clone();
        let attempt = std::thread::spawn(move || move_fixture_entry(&source, &target))
            .join()
            .unwrap();
        assert_eq!(attempt.unwrap_err().raw_os_error(), Some(32));
        assert!(recovery::delete_tree(&creation, &handle, Fault::None).unwrap());
        drop(handle);
        assert!(!entry.exists());
        assert!(!renamed.exists());
        drop(parent);
        remove_fixture_directory(&fixture)
    }
}
