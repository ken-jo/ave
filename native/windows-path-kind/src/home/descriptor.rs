pub(super) const DACL_PRESENT: u16 = 0x0004;
pub(super) const DACL_AUTO_INHERITED: u16 = 0x0400;
pub(super) const DACL_PROTECTED: u16 = crate::security::SE_DACL_PROTECTED;
const SELF_RELATIVE: u16 = 0x8000;
const ACL_HEADER: usize = 8;
const DESCRIPTOR_HEADER: usize = 20;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Snapshot {
    pub owner: Option<Vec<u8>>,
    pub group: Option<Vec<u8>>,
    pub control: u16,
    pub dacl: Dacl,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Dacl {
    Absent,
    Null,
    Present(RawAcl),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RawAcl {
    pub revision: u8,
    pub aces: Vec<RawAce>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RawAce(pub Vec<u8>);

fn word(bytes: &[u8], offset: usize) -> Option<usize> {
    Some(u16::from_le_bytes(bytes.get(offset..offset + 2)?.try_into().ok()?).into())
}

pub(super) fn sid_prefix(bytes: &[u8]) -> Option<&[u8]> {
    let [1, count @ 0..=15, ..] = bytes else {
        return None;
    };
    bytes.get(..8 + usize::from(*count) * 4)
}

impl RawAcl {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let size = word(bytes, 2)?;
        if size != bytes.len() || size < ACL_HEADER || size % 4 != 0 {
            return None;
        }
        let count = word(bytes, 4)?;
        let mut remaining = &bytes[ACL_HEADER..];
        let mut aces = Vec::new();
        for _ in 0..count {
            let length = word(remaining, 2)?;
            if length < 4 || length % 4 != 0 {
                return None;
            }
            let (ace, rest) = remaining.split_at_checked(length)?;
            aces.push(RawAce(ace.to_vec()));
            remaining = rest;
        }
        Some(Self {
            revision: bytes[0],
            aces,
        })
    }

    pub fn serialize(&self) -> Option<Vec<u8>> {
        let mut length = ACL_HEADER;
        for RawAce(bytes) in &self.aces {
            if bytes.len() < 4 || word(bytes, 2)? != bytes.len() || bytes.len() % 4 != 0 {
                return None;
            }
            length = length.checked_add(bytes.len())?;
        }
        let length = u16::try_from(length).ok()?;
        let count = u16::try_from(self.aces.len()).ok()?;
        let mut bytes = vec![self.revision, 0];
        bytes.extend(length.to_le_bytes());
        bytes.extend(count.to_le_bytes());
        bytes.extend([0, 0]);
        for ace in &self.aces {
            bytes.extend_from_slice(&ace.0);
        }
        Some(bytes)
    }
}

pub(super) fn serialize_descriptor(
    owner: Option<&[u8]>,
    acl: Option<&RawAcl>,
    flags: u16,
) -> Option<Vec<u8>> {
    let mut bytes = vec![0; DESCRIPTOR_HEADER];
    bytes[0] = 1;
    let mut control = SELF_RELATIVE | flags;
    if let Some(owner) = owner {
        if sid_prefix(owner)? != owner {
            return None;
        }
        bytes[4..8].copy_from_slice(&(DESCRIPTOR_HEADER as u32).to_le_bytes());
        bytes.extend_from_slice(owner);
    }
    if let Some(acl) = acl {
        control |= DACL_PRESENT;
        let offset = u32::try_from(bytes.len()).ok()?;
        bytes[16..20].copy_from_slice(&offset.to_le_bytes());
        bytes.extend(acl.serialize()?);
    }
    bytes[2..4].copy_from_slice(&control.to_le_bytes());
    Some(bytes)
}

#[cfg(feature = "fixture")]
pub(super) fn snapshot(source: &crate::security::Descriptor) -> Option<Snapshot> {
    let (owner, group) = source.sids()?;
    let dacl = match (source.control & DACL_PRESENT != 0, source.raw_dacl()) {
        (false, None) => Dacl::Absent,
        (true, None) => Dacl::Null,
        (true, Some(bytes)) => Dacl::Present(RawAcl::parse(bytes)?),
        (false, Some(_)) => return None,
    };
    Some(Snapshot {
        owner,
        group,
        control: source.control,
        dacl,
    })
}

// Only the serializer can construct the aligned, self-relative descriptor used
// across the native open and write boundaries.
#[cfg(feature = "fixture")]
pub(super) struct HomeSecurityDescriptor(Vec<u32>);

#[cfg(feature = "fixture")]
impl HomeSecurityDescriptor {
    pub(super) fn new(owner: Option<&[u8]>, acl: Option<&RawAcl>, flags: u16) -> Option<Self> {
        Some(Self(super::aligned(&serialize_descriptor(owner, acl, flags)?)))
    }

    pub(super) fn as_ptr(&self) -> *const u32 {
        self.0.as_ptr()
    }
}
