use super::{
    descriptor::{RawAce, RawAcl, sid_prefix},
    root::SYSTEM,
};

#[derive(Clone, Copy)]
struct Allow<'a> {
    sid: &'a [u8],
    kind: u8,
    flags: u8,
    mask: u32,
    opaque: &'a [u8],
}

impl Allow<'_> {
    fn merge(&mut self, other: Self) -> bool {
        if self.sid != other.sid
            || self.kind != other.kind
            || self.opaque != other.opaque
            || (self.flags ^ other.flags) & 16 != 0
        {
            return false;
        }
        if self.flags == other.flags {
            self.mask |= other.mask;
            return true;
        }
        if self.mask != other.mask {
            return false;
        }
        let combined = inheritance_scope(self.flags) | inheritance_scope(other.flags);
        if let Some(flags) = (0..16).find(|flags| inheritance_scope(*flags) == combined) {
            self.flags = flags | (self.flags & 16);
            return true;
        }
        false
    }
}

fn inheritance_scope(flags: u8) -> u8 {
    let mut scope = u8::from(flags & 8 == 0);
    if flags & 1 != 0 {
        scope |= if flags & 4 == 0 { 0b10100 } else { 0b00100 };
    }
    if flags & 2 != 0 {
        scope |= if flags & 4 == 0 { 0b01010 } else { 0b00010 };
    }
    scope
}

fn acl_rank(kind: u8, flags: u8) -> Option<u8> {
    if flags & 16 != 0 {
        return Some(2);
    }
    match kind {
        1 | 6 | 10 | 12 => Some(0),
        0 | 5 | 9 | 11 => Some(1),
        _ => None,
    }
}

pub(super) fn owner_only_acl(acl: &RawAcl, user: &[u8]) -> Option<bool> {
    configuration_acl(acl, user, false)
}

pub(super) fn configuration_acl(acl: &RawAcl, user: &[u8], allow_root_reads: bool) -> Option<bool> {
    let mut noncanonical = false;
    let mut last_rank = 0;
    let mut grants = Vec::new();
    for RawAce(bytes) in &acl.aces {
        let [kind, flags, _, _, a, b, c, d, principal @ ..] = bytes.as_slice() else {
            return None;
        };
        let mask = u32::from_le_bytes([*a, *b, *c, *d]);
        // DirectorySecurity discards zero masks and inherit-only entries that
        // cannot be inherited before it checks whether it can compact the ACL.
        if mask == 0 || (flags & 3 == 0 && flags & 8 != 0) {
            continue;
        }
        let Some(rank) = acl_rank(*kind, *flags) else {
            continue;
        };
        noncanonical |= last_rank > rank;
        last_rank = rank;
        match kind {
            0 | 9 => {
                let sid = sid_prefix(principal)?;
                if sid != user && sid != SYSTEM && !allow_root_reads {
                    return Some(false);
                }
                let mut rule_flags = flags & 0x1f;
                if rule_flags & 3 == 0 {
                    rule_flags &= !4;
                }
                grants.push(Allow {
                    sid,
                    kind: *kind,
                    flags: rule_flags,
                    mask,
                    opaque: &principal[sid.len()..],
                });
            }
            _ => {}
        }
    }
    if !noncanonical {
        // Canonical access rules combine adjacent compatible explicit grants
        // for the same SID. The raw descriptor remains untouched.
        grants.sort_by_key(|rule| (rule.flags & 16, rule.sid != SYSTEM));
        let mut compacted = Vec::with_capacity(grants.len());
        let mut pairs = grants.into_iter().peekable();
        while let Some(mut grant) = pairs.next() {
            // A successful merge consumes the pair. The resulting rule is
            // never considered for the next merge.
            if pairs.peek().is_some_and(|next| grant.merge(*next)) {
                pairs.next();
            }
            compacted.push(grant);
        }
        grants = compacted;
    }
    let (mut own, mut system) = (0, 0);
    for grant in grants {
        let private = grant.mask == 0x001f01ff && grant.flags == 3;
        if grant.sid == user {
            if !private {
                return Some(false);
            }
            own += 1;
        } else if grant.sid == SYSTEM && private {
            system += 1;
        } else if !allow_root_reads || grant.flags & 3 != 0 || map_generic(grant.mask) & !0x1200a9 != 0 {
            return Some(false);
        }
    }
    Some(own == 1 && system <= 1)
}

fn map_generic(mask: u32) -> u32 {
    let mut mapped = mask & 0x0fffffff;
    for (generic, concrete) in [
        (0x80000000, 0x120089),
        (0x40000000, 0x120116),
        (0x20000000, 0x1200a0),
        (0x10000000, 0x1f01ff),
    ] {
        if mask & generic != 0 {
            mapped |= concrete;
        }
    }
    mapped
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::home::root::ADMINISTRATORS;

    fn rule(kind: u8, flags: u8, mask: u32, sid: &[u8]) -> RawAce {
        let mut bytes = vec![kind, flags];
        bytes.extend(((8 + sid.len()) as u16).to_le_bytes());
        bytes.extend(mask.to_le_bytes());
        bytes.extend(sid);
        RawAce(bytes)
    }

    #[test]
    fn canonical_grants_are_compacted_without_changing_raw_entries() {
        let own = rule(0, 3, 0x001f01ff, ADMINISTRATORS);
        let system = rule(0, 3, 0x001f01ff, SYSTEM);
        let deny = rule(1, 0, 0x00000040, SYSTEM);
        let acl = RawAcl {
            revision: 2,
            aces: vec![deny.clone(), own.clone(), system, own.clone()],
        };
        assert_eq!(owner_only_acl(&acl, ADMINISTRATORS), Some(true));
        let acl = RawAcl {
            revision: 2,
            aces: vec![own.clone(), deny, own],
        };
        assert_eq!(owner_only_acl(&acl, ADMINISTRATORS), Some(false));
    }

    #[test]
    fn compaction_advances_past_each_merged_pair() {
        let own = rule(0, 3, 0x001f01ff, ADMINISTRATORS);
        for (count, owner_only) in [(2, true), (3, false), (4, false)] {
            let acl = RawAcl {
                revision: 2,
                aces: vec![own.clone(); count],
            };
            assert_eq!(owner_only_acl(&acl, ADMINISTRATORS), Some(owner_only));
        }
    }

    #[test]
    fn merge_preserves_inheritance_and_callback_distinctions() {
        let own_oi = rule(0, 1, 0x001f01ff, ADMINISTRATORS);
        let own_ci = rule(0, 2 | 8, 0x001f01ff, ADMINISTRATORS);
        let acl = RawAcl {
            revision: 2,
            aces: vec![own_oi.clone(), own_ci.clone()],
        };
        assert_eq!(owner_only_acl(&acl, ADMINISTRATORS), Some(true));
        let acl = RawAcl {
            revision: 2,
            aces: vec![own_oi, rule(9, 3, 0x001f01ff, ADMINISTRATORS)],
        };
        assert_eq!(owner_only_acl(&acl, ADMINISTRATORS), Some(false));
    }
}
