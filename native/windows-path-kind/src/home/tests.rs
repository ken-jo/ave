use super::{descriptor::*, root::*};

const USER: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 5, 42, 0, 0, 0];
const FOREIGN: &[u8] = &[1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];

fn grant(sid: &[u8]) -> RawAce {
    private_acl(sid)
        .aces
        .into_iter()
        .next()
        .expect("private ACL begins with the requested grant")
}

fn snapshot(owner: &[u8], control: u16, aces: Vec<RawAce>) -> Snapshot {
    Snapshot {
        owner: Some(owner.to_vec()),
        group: Some(ADMINISTRATORS.to_vec()),
        control: DACL_PRESENT | control,
        dacl: Dacl::Present(RawAcl { revision: 2, aces }),
    }
}

fn class(aces: Vec<RawAce>) -> Root {
    Root::classify(&snapshot(USER, DACL_PROTECTED, aces), USER)
}

#[test]
fn raw_acl_round_trip_preserves_opaque_aces_and_order() {
    let callback = RawAce(vec![9, 3, 12, 0, 1, 2, 3, 4, 0xf0, 0xde, 0xbc, 0x9a]);
    let acl = RawAcl {
        revision: 4,
        aces: vec![grant(USER), callback, grant(SYSTEM)],
    };
    let bytes = acl.serialize().unwrap();
    assert_eq!(RawAcl::parse(&bytes), Some(acl.clone()));
    assert_eq!(RawAcl::parse(&bytes[..bytes.len() - 1]), None);
    let mut invalid = bytes.clone();
    invalid[10] = 2;
    assert_eq!(RawAcl::parse(&invalid), None);
    let mut padded = bytes;
    padded.extend([7; 4]);
    let length = padded.len() as u16;
    padded[2..4].copy_from_slice(&length.to_le_bytes());
    assert_eq!(RawAcl::parse(&padded), Some(acl));
}

#[test]
fn serializes_owner_only_and_private_creation_descriptors() {
    let owner_only = serialize_descriptor(Some(USER), None, 0).unwrap();
    assert_eq!(&owner_only[..8], &[1, 0, 0, 0x80, 20, 0, 0, 0]);
    assert_eq!(&owner_only[20..], USER);
    let acl = private_acl(USER);
    let private = serialize_descriptor(Some(USER), Some(&acl), DACL_PROTECTED).unwrap();
    assert_eq!(&private[..8], &[1, 0, 4, 0x90, 20, 0, 0, 0]);
    assert_eq!(&private[8..20], &[0, 0, 0, 0, 0, 0, 0, 0, 32, 0, 0, 0]);
    assert_eq!(&private[20..32], USER);
    assert_eq!(RawAcl::parse(&private[32..]), Some(acl));
}

#[test]
fn protected_repair_retains_denies_and_first_private_system_in_order() {
    let mut deny = grant(FOREIGN);
    deny.0[0] = 1;
    deny.0[1] = 0x13;
    let mut revision_four = snapshot(
        USER,
        DACL_PROTECTED | DACL_AUTO_INHERITED,
        vec![
            grant(SYSTEM),
            deny.clone(),
            grant(FOREIGN),
            grant(USER),
            grant(SYSTEM),
        ],
    );
    let Dacl::Present(acl) = &mut revision_four.dacl else {
        unreachable!()
    };
    acl.revision = 4;
    let repair = Repair::plan(&revision_four, USER).unwrap();
    assert_eq!(repair.acl.revision, 4);
    assert_eq!(repair.removed, 2);
    assert_eq!(repair.flags, DACL_PROTECTED | DACL_AUTO_INHERITED);
    assert_eq!(repair.acl.aces, [grant(SYSTEM), deny, grant(USER)]);
    let mut current = snapshot(USER, repair.flags, repair.acl.aces.clone());
    assert!(repair.verified(&revision_four, &current, USER));
    current.group = Some(SYSTEM.to_vec());
    assert!(!repair.verified(&revision_four, &current, USER));
    current.group = revision_four.group.clone();
    let Dacl::Present(acl) = &mut current.dacl else {
        unreachable!()
    };
    acl.aces.swap(0, 2);
    assert!(!repair.verified(&revision_four, &current, USER));
}

#[test]
fn distinguishes_strict_system_only_upgrade_and_legacy_zero_removal() {
    let private = private_acl(USER);
    assert_eq!(class(private.aces.clone()), Root::Strict);
    assert_eq!(class(vec![grant(SYSTEM), grant(USER)]), Root::Strict);
    let upgrade = snapshot(USER, DACL_PROTECTED, vec![grant(USER)]);
    let repair = Repair::plan(&upgrade, USER).unwrap();
    assert_eq!(repair.removed, -2);
    assert_eq!(repair.flags, DACL_PROTECTED);
    assert_eq!(repair.acl, private);
    let legacy = snapshot(USER, 0, vec![grant(USER)]);
    let repair = Repair::plan(&legacy, USER).unwrap();
    assert_eq!(repair.removed, 0);
    assert_eq!(repair.flags, DACL_PROTECTED | DACL_AUTO_INHERITED);
    assert_eq!(repair.acl, private);
}

#[test]
fn legacy_requires_a_user_entry_and_limits_foreign_inherited_entries() {
    let mut system = grant(SYSTEM);
    system.0[0] = 1; // An inherited deny also counts toward removed foreign entries.
    system.0[1] |= 0x10;
    let mut admin = grant(ADMINISTRATORS);
    admin.0[1] |= 0x10;
    let mut foreign = grant(FOREIGN);
    foreign.0[1] |= 0x10;
    let legacy = snapshot(USER, 0, vec![system.clone(), grant(USER), admin.clone()]);
    assert_eq!(Repair::plan(&legacy, USER).unwrap().removed, 2);
    for aces in [
        vec![system, admin],
        vec![grant(USER), foreign],
        vec![grant(USER), grant(SYSTEM)],
    ] {
        assert_eq!(
            Root::classify(&snapshot(USER, 0, aces), USER),
            Root::Refused
        );
    }
}

#[test]
fn refuses_ambiguous_root_grants_and_dacl_states() {
    assert_eq!(class(vec![]), Root::Refused);
    assert_eq!(class(vec![grant(USER), grant(USER)]), Root::Refused);
    for (kind, flags) in [(9, 3), (5, 3), (0, 0x13), (0, 0x23)] {
        let mut foreign = grant(FOREIGN);
        foreign.0[..2].copy_from_slice(&[kind, flags]);
        assert_eq!(class(vec![grant(USER), foreign]), Root::Refused);
    }
    let aces = private_acl(USER).aces;
    assert_eq!(
        Root::classify(
            &snapshot(ADMINISTRATORS, DACL_PROTECTED, aces.clone()),
            USER
        ),
        Root::Refused
    );
    let mut previous = snapshot(USER, DACL_PROTECTED, aces);
    for dacl in [Dacl::Absent, Dacl::Null] {
        previous.dacl = dacl;
        assert_eq!(Root::classify(&previous, USER), Root::Refused);
    }
}

#[test]
fn refuses_protected_roots_owned_by_another_principal() {
    for owner in [ADMINISTRATORS, SYSTEM] {
        let mut foreign_read = grant(FOREIGN);
        foreign_read.0[4..8].copy_from_slice(&0x0012_00a9_u32.to_le_bytes());
        let root = snapshot(owner, DACL_PROTECTED, vec![grant(USER), foreign_read]);
        assert_eq!(Root::classify(&root, USER), Root::Refused);
        assert!(Repair::plan(&root, USER).is_err());
    }
}
