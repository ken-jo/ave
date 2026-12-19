use super::{
    descriptor::*,
    root::{ADMINISTRATORS, SYSTEM},
};

const ALLOW: u8 = 0;
const DENY: u8 = 1;
const OI: u8 = 1;
const CI: u8 = 2;
const NP: u8 = 4;
const IO: u8 = 8;
const INHERITED: u8 = 16;
const FULL: u32 = 0x001f01ff;
const CREATOR_OWNER: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0];

struct Rule<'a> {
    kind: u8,
    callback: bool,
    flags: u8,
    mask: u32,
    sid: &'a [u8],
}

impl<'a> Rule<'a> {
    fn common(ace: &'a RawAce) -> Option<Self> {
        let [kind, flags, _, _, a, b, c, d, sid @ ..] = ace.0.as_slice() else {
            return None;
        };
        let (kind, callback) = match kind {
            0 | 1 => (*kind, false),
            9 => (ALLOW, true),
            10 => (DENY, true),
            _ => return None,
        };
        Some(Self {
            kind,
            callback,
            flags: *flags,
            mask: u32::from_le_bytes([*a, *b, *c, *d]),
            sid: sid_prefix(sid)?,
        })
    }

    fn applies_to_user(&self, user: &[u8], owner: Option<&[u8]>) -> bool {
        self.sid == user || (self.sid == CREATOR_OWNER && owner == Some(user))
    }
}

fn grant(kind: u8, flags: u8, mask: u32, sid: &[u8]) -> RawAce {
    let mut bytes = vec![kind, flags];
    bytes.extend(((8 + sid.len()) as u16).to_le_bytes());
    bytes.extend(mask.to_le_bytes());
    bytes.extend(sid);
    RawAce(bytes)
}

fn mapped(mask: u32) -> u32 {
    let mut result = mask & 0x0fffffff;
    for (generic, rights) in [
        (0x80000000, 0x00120089),
        (0x40000000, 0x00120116),
        (0x20000000, 0x001200a0),
        (0x10000000, FULL),
    ] {
        if mask & generic != 0 {
            result |= rights;
        }
    }
    result
}

fn inherited_deny(ace: &RawAce) -> bool {
    Rule::common(ace).is_some_and(|rule| rule.kind == DENY && rule.flags & INHERITED != 0)
}

pub(super) fn grants_system(acl: &RawAcl) -> bool {
    acl.aces.iter().filter_map(Rule::common).any(|rule| {
        rule.sid == SYSTEM
            && rule.kind == ALLOW
            && !rule.callback
            && rule.mask == FULL
            && rule.flags == OI | CI
    })
}

pub(super) fn stale_workspace(acl: &RawAcl, user: &[u8], system: bool) -> bool {
    let (mut own, mut seen_system) = (false, false);
    for ace in &acl.aces {
        if ace.0[1] & INHERITED == 0 || inherited_deny(ace) {
            continue;
        }
        let Some(rule) = Rule::common(ace) else {
            return true;
        };
        if rule.kind != ALLOW
            || rule.callback
            || rule.mask != FULL
            || rule.flags != OI | CI | INHERITED
        {
            return true;
        }
        if rule.sid == user && !own {
            own = true;
        } else if system && rule.sid == SYSTEM && !seen_system {
            seen_system = true;
        } else {
            return true;
        }
    }
    !own || seen_system != system
}

pub(super) fn workspace_acl(acl: &RawAcl, user: &[u8], system: bool) -> RawAcl {
    let mut aces: Vec<_> = acl
        .aces
        .iter()
        .filter(|ace| ace.0[1] & INHERITED == 0 || inherited_deny(ace))
        .cloned()
        .collect();
    aces.push(grant(ALLOW, OI | CI | INHERITED, FULL, user));
    if system {
        aces.push(grant(ALLOW, OI | CI | INHERITED, FULL, SYSTEM));
    }
    RawAcl { revision: 2, aces }
}

fn inherit(target: &mut Vec<RawAce>, source: &Rule<'_>, directory: bool, owner: Option<&[u8]>) {
    let propagation = source.flags & (OI | CI);
    if source.callback || propagation & (if directory { OI | CI } else { OI }) == 0 {
        return;
    }
    let creator = source.sid == CREATOR_OWNER;
    let mask = mapped(source.mask);
    let effective = !directory || source.flags & CI != 0;
    let propagate = directory && source.flags & NP == 0;
    let split = creator || mask != source.mask;
    let principal = if creator { owner } else { Some(source.sid) };
    if effective && let Some(sid) = principal {
        let flags = if propagate && !split { propagation } else { 0 };
        target.push(grant(source.kind, INHERITED | flags, mask, sid));
    }
    if propagate && (split || !effective) {
        target.push(grant(
            source.kind,
            INHERITED | IO | propagation,
            source.mask,
            source.sid,
        ));
    }
}

pub(super) fn inherited_acl(parent: &RawAcl, directory: bool, owner: Option<&[u8]>) -> RawAcl {
    let mut aces = Vec::new();
    for source in parent.aces.iter().filter_map(Rule::common) {
        inherit(&mut aces, &source, directory, owner);
    }
    RawAcl { revision: 2, aces }
}

fn passed_down(parent: &RawAcl, rule: &Rule<'_>, directory: bool, owner: Option<&[u8]>) -> bool {
    parent.aces.iter().filter_map(Rule::common).any(|source| {
        source.kind == ALLOW
            && !source.callback
            && source.flags & (if directory { OI | CI } else { OI }) != 0
            && source.applies_to_user(rule.sid, owner)
            && mapped(rule.mask) & !mapped(source.mask) == 0
    })
}

pub(super) fn repair_acl(
    current: &RawAcl,
    parent: Option<&RawAcl>,
    directory: bool,
    owner: Option<&[u8]>,
    user: &[u8],
    strip_foreign: bool,
) -> Option<RawAcl> {
    let user_sources: Vec<_> = parent
        .into_iter()
        .flat_map(|acl| &acl.aces)
        .filter_map(Rule::common)
        .filter(|source| source.kind == ALLOW && source.applies_to_user(user, owner))
        .collect();
    let passed = user_sources
        .iter()
        .filter(|source| !source.callback && source.flags & (if directory { CI } else { OI }) != 0)
        .fold(0, |mask, source| mask | mapped(source.mask));
    let mut user_allowed = false;
    let mut aces = Vec::with_capacity(current.aces.len());
    for entry in &current.aces {
        if let Some(rule) = Rule::common(entry).filter(|rule| rule.kind == ALLOW) {
            let inherited = rule.flags & INHERITED != 0;
            if inherited && !parent.is_none_or(|acl| passed_down(acl, &rule, directory, owner)) {
                continue;
            }
            if !inherited
                && strip_foreign
                && rule.sid != user
                && !matches!(rule.sid, SYSTEM | ADMINISTRATORS)
            {
                continue;
            }
            user_allowed |=
                rule.sid == user && rule.flags & IO == 0 && passed & !mapped(rule.mask) == 0;
        }
        aces.push(entry.clone());
    }
    if aces.len() == current.aces.len() {
        return None;
    }
    if !user_allowed {
        for source in user_sources {
            inherit(&mut aces, &source, directory, owner);
        }
    }
    Some(RawAcl {
        revision: current.revision,
        aces,
    })
}

pub(super) fn stale_foreign(
    acl: &RawAcl,
    parent: &RawAcl,
    directory: bool,
    owner: Option<&[u8]>,
    user: &[u8],
) -> u32 {
    let mut result = 0;
    for rule in acl.aces.iter().filter_map(Rule::common) {
        if rule.kind == ALLOW
            && rule.flags & INHERITED != 0
            && rule.sid != user
            && rule.sid != SYSTEM
            && rule.sid != ADMINISTRATORS
            && !passed_down(parent, &rule, directory, owner)
        {
            result = result.max(if mapped(rule.mask) & !0x001200a9 != 0 {
                2
            } else {
                1
            });
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creator_and_generic_rights_split_without_reordering() {
        let parent = RawAcl {
            revision: 2,
            aces: vec![
                grant(ALLOW, OI | CI, 0x80000000, CREATOR_OWNER),
                grant(DENY, OI | NP, 2, SYSTEM),
                grant(DENY, OI, 4, SYSTEM),
            ],
        };
        assert_eq!(
            inherited_acl(&parent, true, Some(SYSTEM)).aces,
            [
                grant(ALLOW, INHERITED, 0x00120089, SYSTEM),
                grant(ALLOW, INHERITED | IO | OI | CI, 0x80000000, CREATOR_OWNER),
                grant(DENY, INHERITED | IO | OI, 4, SYSTEM),
            ]
        );
        assert_eq!(inherited_acl(&parent, false, Some(SYSTEM)).aces.len(), 3);
    }

    #[test]
    fn repair_preserves_inherited_allows_without_a_parent_acl() {
        let inherited = grant(ALLOW, INHERITED, FULL, SYSTEM);
        let acl = RawAcl {
            revision: 2,
            aces: vec![inherited.clone(), grant(ALLOW, 0, 2, CREATOR_OWNER)],
        };
        assert!(repair_acl(&acl, None, true, None, SYSTEM, false).is_none());
        assert_eq!(
            repair_acl(&acl, None, true, None, SYSTEM, true)
                .unwrap()
                .aces,
            [inherited]
        );
    }

    #[test]
    fn repair_keeps_opaque_entries_denies_and_explicit_grants_in_place() {
        let deny = grant(DENY, INHERITED, 2, CREATOR_OWNER);
        let explicit = grant(ALLOW, 0, 2, CREATOR_OWNER);
        let foreign = grant(ALLOW, INHERITED, FULL, CREATOR_OWNER);
        let parent = RawAcl {
            revision: 2,
            aces: vec![grant(ALLOW, OI | CI, FULL, SYSTEM)],
        };
        let acl = RawAcl {
            revision: 4,
            aces: vec![deny.clone(), foreign, explicit.clone()],
        };
        assert_eq!(stale_foreign(&acl, &parent, true, None, SYSTEM), 2);
        assert_eq!(
            repair_acl(&acl, Some(&parent), true, None, SYSTEM, false).unwrap(),
            RawAcl {
                revision: 4,
                aces: vec![
                    deny,
                    explicit,
                    grant(ALLOW, OI | CI | INHERITED, FULL, SYSTEM)
                ],
            }
        );
    }
}
