use super::{
    descriptor::*, handles::*, identity::Identity, inheritance::grants_system,
    managed::owner_only_acl, recovery::*, root::*,
};
use crate::windows::*;

pub(super) const BOUNDARIES: [&str; 6] = [
    "secrets",
    "subscription-runtimes",
    "keys",
    "certs",
    "config",
    "runtime",
];

fn ownership(raw: &Snapshot, user: &Identity) -> bool {
    let owner = raw.owner.as_deref();
    owner == Some(&user.sid) || (user.administrator && owner == Some(ADMINISTRATORS))
}

fn boundary_descriptor(handle: &Handle) -> Result<Snapshot> {
    let attrs = attributes(handle)?;
    if attrs & REPARSE != 0 {
        return Err(Error::classified(
            Category::Reparse,
            "Directory is a link or junction",
        ));
    }
    if attrs & DIRECTORY == 0 {
        return Err("Path is not a directory".into());
    }
    read_descriptor(handle).map(|(_, raw)| raw)
}

fn owner_only(raw: &Snapshot, user: &Identity) -> Result<bool> {
    if !ownership(raw, user) || raw.control & DACL_PROTECTED == 0 {
        return Ok(false);
    }
    let Dacl::Present(acl) = &raw.dacl else {
        return Ok(false);
    };
    owner_only_acl(acl, &user.sid).ok_or_else(|| Error::from("Directory security is invalid"))
}

pub(super) fn add_system(handle: &Handle, user: &Identity) -> Result<()> {
    let (_, raw) = read_descriptor(handle)?;
    let Dacl::Present(mut acl) = raw.dacl else {
        return Err("Private directory has no DACL".into());
    };
    if grants_system(&acl) {
        return Ok(());
    }
    acl.aces
        .extend(private_acl(&user.sid).aces.into_iter().skip(1));
    write_acl(
        handle,
        &acl,
        DACL_PROTECTED | (raw.control & DACL_AUTO_INHERITED),
        "Private directory SYSTEM entry could not be added",
    )?;
    let verified = owner_only(&boundary_descriptor(handle)?, user)?;
    if !verified
        || !matches!(read_descriptor(handle)?.1.dacl, Dacl::Present(acl) if grants_system(&acl))
    {
        return Err(Error::classified(
            Category::ReadBack,
            "Private directory SYSTEM entry protection is unverified",
        ));
    }
    Ok(())
}

pub(super) struct Outcome {
    pub skipped_links: Option<u64>,
    pub warnings: Vec<Warning>,
}

fn create(creation: &Creation, home: &Handle, name: &[u16], fault: Fault) -> Result<Handle> {
    let handle =
        open(creation, home, name, CREATE, true, true, true)?.ok_or("Directory does not exist")?;
    fault.stop(Fault::LiveCreated);
    Ok(handle)
}

fn repair(
    home: &Handle,
    name: &str,
    creation: &Creation,
    user: &Identity,
    fault: Fault,
    step: &mut &'static str,
    verified_live: Option<Handle>,
) -> Result<Outcome> {
    let leaf = ascii(name);
    let pending = ascii(&format!("{name}.unprotected-recovery"));
    let complete_name = format!("{name}.unprotected-complete");
    let complete = ascii(&complete_name);
    let mut live = match verified_live {
        Some(handle) => Some(handle),
        None => open(creation, home, &leaf, OPEN, true, true, true)?,
    };
    let mut aside = open(creation, home, &pending, OPEN, true, true, false)?;
    let mut finished = open(creation, home, &complete, OPEN, true, true, false)?;
    if aside.is_some() && finished.is_some() {
        return Err("Multiple repair states exist".into());
    }
    let fresh = live.is_none();
    if fresh {
        if let Some(handle) = finished.take() {
            *step = "recover";
            move_entry(&handle, home, &pending)?;
            aside = Some(handle);
        }
        *step = "create";
        live = Some(create(creation, home, &leaf, fault)?);
    }
    let mut live = live.expect("the live handle was opened or created");
    let security = boundary_descriptor(&live)?;
    if !ownership(&security, user) {
        return Err(Error::classified(
            Category::Owner,
            "Directory is owned by another account",
        ));
    }
    let valid = owner_only(&security, user)?;
    let mut warnings = Vec::new();
    if let Some(finished) = finished {
        if !valid {
            return Err("Completed repair has no protected live directory".into());
        }
        *step = "system";
        add_system(&live, user)?;
        let notice = verified_marker(creation, &live, NOTICE_MARKER)?;
        *step = "delete";
        warnings.extend(cleanup(creation, &finished, complete_name, fault));
        return Ok(Outcome {
            skipped_links: notice.is_some().then_some(0),
            warnings,
        });
    }
    if aside.is_none() && valid {
        *step = "system";
        add_system(&live, user)?;
        let notice = has_marker(creation, &live, NOTICE_MARKER)?;
        return Ok(Outcome {
            skipped_links: notice.then_some(0),
            warnings,
        });
    }
    if aside.is_none() {
        *step = "rename";
        move_entry(&live, home, &pending)?;
        fault.stop(Fault::LiveMoved);
        aside = Some(live);
        *step = "create";
        live = create(creation, home, &leaf, fault)?;
    } else if !fresh {
        *step = "restart";
        let created = valid && has_marker(creation, &live, REPAIR_MARKER)?;
        let abandoned = format!("{name}.unprotected-abandoned-{}", unique_suffix()?);
        move_entry(&live, home, &ascii(&abandoned))?;
        // Windows can refuse the directory rename while the marker is open
        // with the marker's existing share flags. Recheck it inside the moved
        // directory and dispose of that exact marker before draining its tree.
        let verified = if created {
            verified_marker(creation, &live, REPAIR_MARKER)?
                .is_some_and(|marker| crate::directory::discard_home_entry(&marker))
        } else {
            false
        };
        if verified {
            warnings.extend(cleanup(creation, &live, abandoned, fault));
        } else {
            warnings.push(Warning {
                prefix: "Unmarked interrupted directory retained: ",
                name: abandoned,
                error: None,
            });
        }
        drop(live);
        live = create(creation, home, &leaf, fault)?;
    }
    let aside = aside.expect("recovery source is held");
    ensure_marker(creation, &live, REPAIR_MARKER)?;
    fault.stop(Fault::RepairMarked);
    *step = "copy";
    let skipped = if name == "runtime" {
        0
    } else {
        copy_tree(creation, &aside, &live, fault)?
    };
    *step = "verify";
    if !owner_only(&boundary_descriptor(&live)?, user)? {
        return Err("Fresh boundary protection failed verification".into());
    }
    ensure_marker(creation, &live, NOTICE_MARKER)?;
    fault.stop(Fault::NoticeMarked);
    *step = "complete";
    move_entry(&aside, home, &complete)?;
    fault.stop(Fault::CompleteMoved);
    *step = "delete";
    warnings.extend(cleanup(creation, &aside, complete_name, fault));
    Ok(Outcome {
        skipped_links: Some(skipped),
        warnings,
    })
}

pub(super) fn transaction(
    home: &Handle,
    name: &str,
    creation: &Creation,
    user: &Identity,
    fault: Fault,
) -> Result<Outcome> {
    transaction_with_live(home, name, creation, user, fault, None).map(|(outcome, _)| outcome)
}

pub(super) fn transaction_with_live(
    home: &Handle,
    name: &str,
    creation: &Creation,
    user: &Identity,
    fault: Fault,
    verified_live: Option<Handle>,
) -> Result<(Outcome, Handle)> {
    let mut step = "open";
    let result = repair(home, name, creation, user, fault, &mut step, verified_live).map_err(
        |mut error| {
            error.step = Some(step);
            error
        },
    )?;
    let directory = open(creation, home, &ascii(name), OPEN, true, true, true)?
        .ok_or("Directory does not exist")?;
    Ok((result, directory))
}

pub(super) const TERMINAL_NONCE_FILE: &str = ".ave-terminal-nonce";

pub(super) fn write_terminal_nonce(
    directory: &Handle,
    creation: &Creation,
    user: &Identity,
    nonce: &[u8],
) -> Result<()> {
    if !owner_only(&boundary_descriptor(directory)?, user)? {
        return Err(Error::classified(
            Category::ReadBack,
            "Terminal directory protection is unverified",
        ));
    }
    let file = open(
        creation,
        directory,
        &ascii(TERMINAL_NONCE_FILE),
        CREATE,
        false,
        true,
        true,
    )?
    .ok_or("Terminal nonce could not be created")?;
    write_all(file.raw(), nonce).map_err(Error::system("Terminal nonce could not be written"))
}
