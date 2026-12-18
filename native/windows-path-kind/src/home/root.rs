use super::descriptor::*;

pub(super) const SYSTEM: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0];
pub(super) const ADMINISTRATORS: &[u8] = &[1, 2, 0, 0, 0, 0, 0, 5, 32, 0, 0, 0, 32, 2, 0, 0];
const ALLOW: u8 = 0;
const DENY: u8 = 1;
const INHERITED: u8 = 0x10;
const INHERIT_BOTH: u8 = 3;
const FULL_CONTROL: u32 = 0x001f01ff;

struct CommonAce<'a> {
    kind: u8,
    flags: u8,
    mask: u32,
    sid: &'a [u8],
}

impl<'a> CommonAce<'a> {
    fn parse(ace: &'a RawAce) -> Option<Self> {
        let [kind @ (ALLOW | DENY), flags, _, _, a, b, c, d, sid @ ..] = ace.0.as_slice() else {
            return None;
        };
        if flags & !0x1f != 0 {
            return None;
        }
        Some(Self {
            kind: *kind,
            flags: *flags,
            mask: u32::from_le_bytes([*a, *b, *c, *d]),
            sid: sid_prefix(sid)?,
        })
    }

    fn is_private_grant(&self) -> bool {
        self.kind == ALLOW && self.flags == INHERIT_BOTH && self.mask == FULL_CONTROL
    }
}

fn private_grant(sid: &[u8]) -> RawAce {
    // Validated SIDs contain at most 15 subauthorities.
    let length = (8 + sid.len()) as u16;
    let mut bytes = vec![ALLOW, INHERIT_BOTH];
    bytes.extend(length.to_le_bytes());
    bytes.extend(FULL_CONTROL.to_le_bytes());
    bytes.extend_from_slice(sid);
    RawAce(bytes)
}

pub(super) fn private_acl(user: &[u8]) -> RawAcl {
    RawAcl {
        revision: 2,
        aces: vec![private_grant(user), private_grant(SYSTEM)],
    }
}

fn foreign_allows(acl: &RawAcl, user: &[u8]) -> Option<(Vec<usize>, bool)> {
    let mut owner_grant = false;
    let mut system = false;
    let mut foreign = Vec::new();
    for (index, raw) in acl.aces.iter().enumerate() {
        let ace = CommonAce::parse(raw)?;
        if ace.kind == DENY {
            continue;
        }
        if ace.flags & INHERITED != 0 {
            return None;
        }
        if ace.sid == user {
            if owner_grant || !ace.is_private_grant() {
                return None;
            }
            owner_grant = true;
        } else if !system && ace.sid == SYSTEM && ace.is_private_grant() {
            system = true;
        } else {
            foreign.push(index);
        }
    }
    owner_grant.then_some((foreign, system))
}

fn legacy_removal_count(acl: &RawAcl, user: &[u8]) -> Option<usize> {
    let mut user_entry = false;
    let mut removed = 0;
    for raw in &acl.aces {
        let ace = CommonAce::parse(raw)?;
        let inherited = ace.flags & INHERITED != 0;
        if !inherited && (ace.sid != user || ace.kind != ALLOW) {
            return None;
        }
        if ace.sid == user {
            user_entry = true;
        } else if inherited && matches!(ace.sid, SYSTEM | ADMINISTRATORS) {
            removed += 1;
        } else {
            return None;
        }
    }
    user_entry.then_some(removed)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Root {
    Refused,
    Strict,
    Protected { foreign: Vec<usize>, system: bool },
    Legacy { removed: usize },
}

impl Root {
    pub fn classify(snapshot: &Snapshot, user: &[u8]) -> Self {
        let Dacl::Present(acl) = &snapshot.dacl else {
            return Self::Refused;
        };
        if snapshot.owner.as_deref() != Some(user) {
            return Self::Refused;
        }
        if snapshot.control & DACL_PROTECTED == 0 {
            return match legacy_removal_count(acl, user) {
                Some(removed) => Self::Legacy { removed },
                None => Self::Refused,
            };
        }
        match foreign_allows(acl, user) {
            Some((foreign, true)) if foreign.is_empty() => Self::Strict,
            Some((foreign, system)) => Self::Protected { foreign, system },
            None => Self::Refused,
        }
    }
}

pub(super) struct Repair {
    pub acl: RawAcl,
    pub flags: u16,
    pub removed: i32,
}

impl Repair {
    pub fn plan(previous: &Snapshot, user: &[u8]) -> Result<Self, i32> {
        let mut flags = DACL_PROTECTED | (previous.control & DACL_AUTO_INHERITED);
        let (acl, removed) = match Root::classify(previous, user) {
            Root::Strict => return Err(-2),
            Root::Refused => return Err(-1),
            Root::Legacy { removed } => {
                flags |= DACL_AUTO_INHERITED;
                (private_acl(user), removed as i32)
            }
            Root::Protected { foreign, system } => {
                let Dacl::Present(acl) = &previous.dacl else {
                    unreachable!("protected classification requires a present ACL");
                };
                let mut acl = acl.clone();
                let count = foreign.len() as i32;
                let mut index = 0;
                acl.aces.retain(|_| {
                    let keep = foreign.binary_search(&index).is_err();
                    index += 1;
                    keep
                });
                if !system {
                    acl.aces.push(private_grant(SYSTEM));
                }
                (acl, if count == 0 { -2 } else { count })
            }
        };
        Ok(Self {
            acl,
            flags,
            removed,
        })
    }

    pub fn verified(&self, previous: &Snapshot, current: &Snapshot, user: &[u8]) -> bool {
        Root::classify(current, user) == Root::Strict
            && previous.group == current.group
            && matches!(&current.dacl, Dacl::Present(acl) if self.acl.aces == acl.aces)
    }
}
