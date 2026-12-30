//! Read the active routes for the MXC startup check without starting a PowerShell host.
//! No address, route or listener observations are retained between checks.
use std::{
    ffi::c_void,
    mem::{offset_of, size_of},
    net::{Ipv4Addr, Ipv6Addr},
    ptr, slice,
};

const V4: u16 = 2;
const V6: u16 = 23;
const PREFERRED: u32 = 4; // IpDadStatePreferred
const FIRST_PORT: u16 = 49152;

// netioapi.h on Windows x64 and arm64. Keep the row stride even for fields we don't read.
#[repr(C)]
struct Address {
    family: u16,
    port: u16,
    ipv4_or_flow: [u8; 4],
    ipv6: [u8; 16],
    scope: u32,
}
#[repr(C)]
struct Route {
    luid: u64,
    index: u32,
    address: Address,
    prefix: u8,
    next_hop: Address,
    site_prefix: u8,
    valid: u32,
    preferred: u32,
    metric: u32,
    protocol: u32,
    flags: [u8; 4],
    age: u32,
    origin: u32,
}
#[repr(C)]
struct Unicast {
    address: Address,
    luid: u64,
    index: u32,
    origins: [u32; 2],
    valid: u32,
    preferred: u32,
    prefix: u8,
    skip: u8,
    state: u32,
    scope: u32,
    created: i64,
}
#[repr(C)]
struct Interface {
    family: u16,
    luid: u64,
    index: u32,
    max_size: u32,
    identifier: u64,
    intervals: [u32; 2],
    flags: [u8; 9],
    options: [u32; 7],
    zones: [u32; 16],
    site_prefix: u32,
    metric: u32,
    mtu: u32,
    features: [u8; 4],
    reachable: u32,
    offload: [u8; 3],
}
#[repr(C)]
struct Table<T> {
    count: u32,
    rows: [T; 0],
}
const _: () = {
    assert!(size_of::<Address>() == 28);
    assert!(size_of::<Route>() == 104 && offset_of!(Route, metric) == 84);
    assert!(size_of::<Interface>() == 168 && offset_of!(Interface, metric) == 148);
    assert!(size_of::<Unicast>() == 80 && offset_of!(Unicast, state) == 64);
};

#[link(name = "iphlpapi")]
unsafe extern "system" {
    fn GetIpForwardTable2(family: u16, table: *mut *mut Table<Route>) -> u32;
    fn GetUnicastIpAddressTable(family: u16, table: *mut *mut Table<Unicast>) -> u32;
    fn GetIpInterfaceEntry(row: *mut Interface) -> u32;
    fn GetExtendedTcpTable(
        buffer: *mut c_void,
        size: *mut u32,
        sorted: i32,
        family: u32,
        class: u32,
        reserved: u32,
    ) -> u32;
    fn FreeMibTable(memory: *mut c_void);
}

struct Rows<T>(*mut Table<T>);
impl<T> Drop for Rows<T> {
    fn drop(&mut self) {
        unsafe { FreeMibTable(self.0.cast()) }
    }
}
impl<T> Rows<T> {
    fn get(
        family: u16,
        read: unsafe extern "system" fn(u16, *mut *mut Table<T>) -> u32,
    ) -> Option<Self> {
        let mut table = ptr::null_mut();
        if unsafe { read(family, &mut table) } != 0 || table.is_null() {
            return None;
        }
        Some(Self(table))
    }
    fn rows(&self) -> &[T] {
        // The OS owns the counted buffer until FreeMibTable. The first row is aligned for T.
        unsafe { slice::from_raw_parts((*self.0).rows.as_ptr(), (*self.0).count as usize) }
    }
}

fn lan(routes: &[Route]) -> Option<Ipv4Addr> {
    let mut selected: Option<(u64, u32)> = None;
    for route in routes
        .iter()
        .filter(|r| r.address.family == V4 && r.prefix == 0 && r.address.ipv4_or_flow == [0; 4])
    {
        let mut iface: Interface = unsafe { std::mem::zeroed() };
        iface.family = V4;
        iface.luid = route.luid;
        if unsafe { GetIpInterfaceEntry(&mut iface) } != 0 || iface.index != route.index {
            return None;
        }
        let cost = u64::from(route.metric) + u64::from(iface.metric);
        // Let the compatibility reader resolve ties across distinct interfaces.
        if let Some((best, idx)) = selected {
            if cost == best && idx != route.index {
                return None;
            }
            if cost >= best {
                continue;
            }
        }
        selected = Some((cost, route.index));
    }
    let (_, idx) = selected?;
    let table = Rows::get(V4, GetUnicastIpAddressTable)?;
    let mut usable = table
        .rows()
        .iter()
        .filter(|r| r.index == idx && r.address.family == V4 && r.state == PREFERRED && r.skip == 0)
        .map(|r| Ipv4Addr::from(r.address.ipv4_or_flow))
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified());
    let first = usable.next()?;
    usable.next().is_none().then_some(first)
}

// iprtrmib.h: TCP_TABLE_OWNER_PID_LISTENER returns IPv4 and IPv6 rows of
// 6 and 14 DWORDs respectively. Both hold the local port in network byte order.
fn unused_port() -> Option<u16> {
    let mut in_use = [false; 16384];
    let mut buf = vec![0_u32; 1024];
    for (family, stride, field) in [(V4, 6, 2), (V6, 14, 5)] {
        let mut size = u32::try_from(buf.len() * 4).ok()?;
        let read = |buf: &mut [u32], size: &mut u32| unsafe {
            GetExtendedTcpTable(buf.as_mut_ptr().cast(), size, 0, family.into(), 3, 0)
        };
        let mut status = read(&mut buf, &mut size);
        if status == 122 && (4..=4_194_304).contains(&size) {
            buf.resize((size as usize).div_ceil(4), 0);
            status = read(&mut buf, &mut size);
        }
        if status != 0 {
            return None;
        }
        let words = (buf[0] as usize).checked_mul(stride)?;
        for row in buf.get(1..=words)?.chunks_exact(stride) {
            let port = u16::from_be(row[field] as u16);
            if port >= FIRST_PORT {
                in_use[(port - FIRST_PORT) as usize] = true
            }
        }
    }
    in_use
        .iter()
        .position(|b| !*b)
        .map(|p| FIRST_PORT + p as u16)
}

fn snapshot() -> Option<String> {
    let table = Rows::get(0, GetIpForwardTable2)?;
    let address = lan(table.rows())?;
    let prefixes = table
        .rows()
        .iter()
        .filter(|r| r.address.family == V6)
        .map(|r| format!("\"{}/{}\"", Ipv6Addr::from(r.address.ipv6), r.prefix))
        .collect::<Vec<_>>();
    Some(format!(
        "AVE_MXC_IPV6_ROUTES [{}]\n{}:{}",
        prefixes.join(","),
        address,
        unused_port()?
    ))
}

pub fn run() -> u8 {
    match snapshot() {
        Some(text) => {
            println!("{text}");
            0
        }
        None => 1,
    }
}
