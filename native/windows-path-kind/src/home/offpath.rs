use super::{
    admission::full_path,
    descriptor::{DACL_PROTECTED, Dacl},
    handles::*,
    identity::Identity,
    managed::configuration_acl,
    protocol::quote,
    recovery::{self, Fault},
    root::ADMINISTRATORS,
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
    let Some(request) = std::str::from_utf8(&bytes).ok().and_then(parse) else {
        return 2;
    };
    let result = match request.operation {
        "remove-item" if request.budget == 0 && request.start == 0 && request.claim.is_none() => {
            remove(&request.path, &request.paths).map(|()| r#"["removed"]"#.to_owned())
        }
        "repair-item" if request.start == 0 && request.claim.is_none() => inherit(&request),
        "repair-inheritance" | "scan-inheritance"
            if request.paths.is_empty() && request.start == 0 && request.claim.is_none() =>
        {
            inherit(&request)
        }
        _ => return 2,
    };
    let row = result.unwrap_or_else(|error| format!(r#"["{}"]"#, error.category.text()));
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
        return Ok(format!(r#"["scanned",{}]"#, scan_row(&result)));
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
        scan_row(&after),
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

fn remove(anchor: &[u16], segments: &[Vec<u16>]) -> Result<()> {
    let Some((item, directories)) = segments.split_last() else {
        return Err("Item path is invalid".into());
    };
    let parts = pin::components(anchor).ok_or("Directory path is invalid")?;
    let [root, ancestors @ .., home] = parts.as_slice() else {
        return Err("Directory path is invalid".into());
    };
    let user = Identity::current().map_err(Error::system("Windows identity is unavailable"))?;
    let creation = Creation::new(&user.sid)?;
    let root_handle = open_absolute(root, 0x00100001, SHARE_ALL, BACKUP_SEMANTICS | OPEN_REPARSE)
        .map_err(Error::system("Directory parent handle could not be opened"))?;
    super::admission::directory(&root_handle)?;
    let mut held = vec![root_handle];
    let mut above = root;
    for ancestor in ancestors {
        let options = HomeOpen {
            access: 0x00100001,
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
