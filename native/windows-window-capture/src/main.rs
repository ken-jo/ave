//! Captures one top-level window's composited image with Windows.Graphics.Capture and writes it as a PNG.
//!
//!   ave-window-capture --preflight
//!   ave-window-capture --observe-inactive <hwnd> <owner-pid>
//!   ave-window-capture <hwnd> <owner-pid> <dip-width> <dip-height> <out.png>
//!
//! A refused capture prints `{"error":"native-capture-failed:<stage>:<hresult>"}`, naming the call that failed.
//!
//! Pixels are physical. The JSON on stdout reports the captured frame, the client area and the window's DPI in the same
//! physical screen space, so a caller can map a CSS point onto the image. The target is never activated; the
//! foreground process is recorded before and after, and any activation of the owner during the capture is reported.

use std::ffi::c_void;
use std::process::exit;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{GENERIC_WRITE, HMODULE, HWND, POINT, RECT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatPng, GUID_WICPixelFormat32bppBGRA, IWICImagingFactory, WICBitmapEncoderNoCache,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::WinRT::Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForWindow, SetProcessDpiAwarenessContext};
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, EVENT_SYSTEM_FOREGROUND, GA_ROOT, GetAncestor, GetClientRect, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow,
    GWL_EXSTYLE, GetWindowLongW, IsWindowVisible, MSG, PM_REMOVE, PeekMessageW, TranslateMessage, WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS,
    WS_EX_NOACTIVATE,
};
use windows::core::{HSTRING, Interface, factory};

/// The first frame normally arrives within a few compositor ticks; a window that never produces one is reported, not awaited forever.
const FRAME_WAIT: Duration = Duration::from_secs(5);

static TARGET_ACTIVATED: AtomicBool = AtomicBool::new(false);

fn fail(code: i32, error: &str) -> ! {
    println!("{{\"error\":\"{error}\"}}");
    exit(code);
}

fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid
}

fn foreground_pid() -> i64 {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_invalid() { -1 } else { i64::from(window_pid(hwnd)) }
}

unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    TARGET_ACTIVATED.store(true, Ordering::SeqCst);
}

#[test]
fn owner_foreground_event_survives_popup_destruction() {
    TARGET_ACTIVATED.store(false, Ordering::SeqCst);
    // Simulate a queued notification whose window is already unavailable at delivery.
    unsafe { on_foreground(HWINEVENTHOOK::default(), EVENT_SYSTEM_FOREGROUND, HWND::default(), 0, 0, 0, 0) };
    assert!(TARGET_ACTIVATED.load(Ordering::SeqCst));
}

fn pump_messages() {
    let mut message = MSG::default();
    unsafe {
        while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

struct Bitmap {
    width: u32,
    height: u32,
    /// Tightly packed BGRA rows.
    pixels: Vec<u8>,
    /// Whether the OS accepted capturing without the on-screen yellow border (it never appears in the frames).
    borderless: bool,
}

/// The capture call that failed, so a refused capture names its stage and not only the HRESULT several calls share.
struct Failure {
    stage: &'static str,
    error: windows::core::Error,
}

trait Stage<T> {
    fn at(self, stage: &'static str) -> Result<T, Failure>;
}

impl<T> Stage<T> for windows::core::Result<T> {
    fn at(self, stage: &'static str) -> Result<T, Failure> {
        self.map_err(|error| Failure { stage, error })
    }
}

fn capture(hwnd: HWND) -> Result<Option<Bitmap>, Failure> {
    let mut device: Option<ID3D11Device> = None;
    let mut context: Option<ID3D11DeviceContext> = None;
    unsafe {
        D3D11CreateDevice(None, D3D_DRIVER_TYPE_HARDWARE, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION,
            Some(&mut device), None, Some(&mut context)).at("d3d-device")?;
    }
    let (device, context) = (device.expect("D3D11 device"), context.expect("D3D11 context"));
    let winrt_device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&device.cast::<IDXGIDevice>().at("dxgi-device")?) }
        .and_then(|device| device.cast()).at("winrt-device")?;
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().at("capture-interop")?;
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }.at("capture-item")?;
    let size = item.Size().at("capture-item-size")?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size)
        .at(if size.Width <= 0 || size.Height <= 0 { "frame-pool-empty-item" } else { "frame-pool" })?;
    let session = pool.CreateCaptureSession(&item).at("capture-session")?;
    // Both are optional OS features; a capture without them is still the window's own composited image.
    let _ = session.SetIsCursorCaptureEnabled(false);
    let borderless = session.SetIsBorderRequired(false).is_ok();
    session.StartCapture().at("start-capture")?;
    let started = Instant::now();
    let frame = loop {
        pump_messages();
        if let Ok(frame) = pool.TryGetNextFrame() {
            break Some(frame);
        }
        if started.elapsed() > FRAME_WAIT {
            break None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let Some(frame) = frame else {
        session.Close().at("close")?;
        pool.Close().at("close")?;
        return Ok(None);
    };
    let content = frame.ContentSize().at("frame-content")?;
    let texture: ID3D11Texture2D =
        unsafe { frame.Surface().and_then(|surface| surface.cast::<IDirect3DDxgiInterfaceAccess>()).and_then(|access| access.GetInterface()) }
            .at("frame-surface")?;
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut desc) };
    // The pool surface keeps the size it was created with; only the content rectangle is the window.
    let width = (content.Width.max(0) as u32).min(desc.Width);
    let height = (content.Height.max(0) as u32).min(desc.Height);
    let staging_desc = D3D11_TEXTURE2D_DESC {
        Width: width, Height: height, MipLevels: 1, ArraySize: 1, Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 }, Usage: D3D11_USAGE_STAGING,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32, ..Default::default()
    };
    let mut staging: Option<ID3D11Texture2D> = None;
    unsafe { device.CreateTexture2D(&staging_desc, None, Some(&mut staging)) }.at(if width == 0 || height == 0 { "staging-empty-frame" } else { "staging" })?;
    let staging = staging.expect("staging texture");
    let region = D3D11_BOX { left: 0, top: 0, front: 0, right: width, bottom: height, back: 1 };
    unsafe { context.CopySubresourceRegion(&staging, 0, 0, 0, 0, &texture, 0, Some(&region)) };
    drop(texture);
    frame.Close().at("close")?;
    session.Close().at("close")?;
    pool.Close().at("close")?;
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe { context.Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)) }.at("staging-map")?;
    let row = width as usize * 4;
    let mut pixels = vec![0u8; row * height as usize];
    for y in 0..height as usize {
        let source = unsafe { std::slice::from_raw_parts((mapped.pData as *const u8).add(y * mapped.RowPitch as usize), row) };
        pixels[y * row..(y + 1) * row].copy_from_slice(source);
    }
    unsafe { context.Unmap(&staging, 0) };
    Ok(Some(Bitmap { width, height, pixels, borderless }))
}

fn write_png(path: &str, bitmap: &Bitmap) -> windows::core::Result<()> {
    unsafe {
        let factory: IWICImagingFactory = CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)?;
        let stream = factory.CreateStream()?;
        stream.InitializeFromFilename(&HSTRING::from(path), GENERIC_WRITE.0)?;
        let encoder = factory.CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())?;
        encoder.Initialize(&stream, WICBitmapEncoderNoCache)?;
        let mut frame = None;
        let mut options = None;
        encoder.CreateNewFrame(&mut frame, &mut options)?;
        let frame = frame.expect("PNG frame");
        frame.Initialize(options.as_ref())?;
        frame.SetSize(bitmap.width, bitmap.height)?;
        let mut format = GUID_WICPixelFormat32bppBGRA;
        frame.SetPixelFormat(&mut format)?;
        if format != GUID_WICPixelFormat32bppBGRA {
            return Err(windows::core::Error::from_hresult(windows::Win32::Foundation::E_UNEXPECTED));
        }
        frame.WritePixels(bitmap.height, bitmap.width * 4, &bitmap.pixels)?;
        frame.Commit()?;
        encoder.Commit()?;
    }
    Ok(())
}

fn rect_json(rect: &RECT) -> String {
    format!("{{\"x\":{},\"y\":{},\"width\":{},\"height\":{}}}", rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)
}

fn check_target(hwnd: HWND, owner_pid: u32) {
    // Only a top-level window of the named process: a child handle or another process's window is refused.
    if owner_pid == 0 || !unsafe { IsWindow(Some(hwnd)) }.as_bool() || unsafe { GetAncestor(hwnd, GA_ROOT) } != hwnd || window_pid(hwnd) != owner_pid {
        fail(4, "native-capture-window-unavailable");
    }
}

fn observe_foreground(owner_pid: u32) -> HWINEVENTHOOK {
    // Filter at event generation. A queued event's HWND can be destroyed or reused before delivery.
    let hook = unsafe {
        SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(on_foreground), owner_pid, 0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS)
    };
    if hook.is_invalid() {
        fail(5, "foreground-observer-unavailable");
    }
    hook
}

fn has_no_activate(hwnd: HWND) -> bool {
    // A failed read returns zero and must also fail the check.
    (unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32 & WS_EX_NOACTIVATE.0) != 0
}

fn observe_inactive(hwnd: HWND, owner_pid: u32) {
    check_target(hwnd, owner_pid);
    let hook = observe_foreground(owner_pid);
    if !has_no_activate(hwnd) {
        fail(5, "WS_EX_NOACTIVATE-missing-before-capture");
    }
    if foreground_pid() == i64::from(owner_pid) {
        fail(5, "owner-activated");
    }
    // The parent waits for readiness before enabling activation and closes stdin only after restoration.
    // Out-of-context events are delivered on the thread that installed the hook.
    let finished = std::thread::spawn(|| std::io::stdin().read_line(&mut String::new()));
    println!("ready");
    while !finished.is_finished() {
        pump_messages();
        std::thread::sleep(Duration::from_millis(5));
    }
    if !matches!(finished.join(), Ok(Ok(0))) {
        fail(5, "foreground-observer-input-failed");
    }
    check_target(hwnd, owner_pid);
    if !has_no_activate(hwnd) {
        fail(5, "WS_EX_NOACTIVATE-not-restored");
    }
    pump_messages();
    let _ = unsafe { UnhookWinEvent(hook) };
    if TARGET_ACTIVATED.load(Ordering::SeqCst) || foreground_pid() == i64::from(owner_pid) {
        fail(5, "owner-activated");
    }
    println!("restored");
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 4 && args[1] == "--observe-inactive" {
        let (Ok(hwnd), Ok(pid)) = (args[2].parse::<usize>(), args[3].parse::<u32>()) else { fail(3, "invalid-native-capture-target") };
        return observe_inactive(HWND(hwnd as *mut c_void), pid);
    }
    // Physical pixels everywhere: frame bounds, client origin and the captured surface agree only when this process is per-monitor aware.
    if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }.is_err() {
        fail(2, "per-monitor-dpi-awareness-unavailable");
    }
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        fail(2, "winrt-unavailable");
    }
    let supported = GraphicsCaptureSession::IsSupported().unwrap_or(false);
    if args.iter().any(|arg| arg == "--preflight") {
        println!("{{\"graphicsCaptureSupported\":{supported}}}");
        return;
    }
    if !supported {
        fail(2, "graphics-capture-unsupported");
    }
    let parsed = (args.len() == 6).then(|| {
        (args[1].parse::<u64>().ok(), args[2].parse::<u32>().ok(), args[3].parse::<u32>().ok(), args[4].parse::<u32>().ok())
    });
    let Some((Some(window_id), Some(owner_pid), Some(width), Some(height))) = parsed else { fail(3, "invalid-native-capture-target") };
    if window_id == 0 || width == 0 || height == 0 {
        fail(3, "invalid-native-capture-target");
    }
    let hwnd = HWND(window_id as usize as *mut c_void);
    check_target(hwnd, owner_pid);
    let frontmost_before = foreground_pid();
    let hook = observe_foreground(owner_pid);
    let bitmap = match capture(hwnd) {
        Ok(Some(bitmap)) => bitmap,
        Ok(None) => fail(5, "native-capture-no-frame"),
        Err(Failure { stage, error }) => fail(5, &format!("native-capture-failed:{stage}:{:#010x}", error.code().0)),
    };
    let mut window_rect = RECT::default();
    let mut frame = RECT::default();
    let mut cloaked = 0u32;
    let mut client = RECT::default();
    let mut origin = POINT::default();
    unsafe {
        if GetWindowRect(hwnd, &mut window_rect).is_err()
            || DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut frame as *mut RECT as *mut c_void, size_of::<RECT>() as u32).is_err()
            || DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut c_void, size_of::<u32>() as u32).is_err()
            || GetClientRect(hwnd, &mut client).is_err()
            || !ClientToScreen(hwnd, &mut origin).as_bool()
        {
            fail(5, "native-capture-geometry-unavailable");
        }
    }
    let client = RECT { left: origin.x, top: origin.y, right: origin.x + client.right, bottom: origin.y + client.bottom };
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    let on_screen = unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() } && cloaked == 0;
    if let Err(error) = write_png(&args[5], &bitmap) {
        fail(5, &format!("native-capture-png-failed:{:#010x}", error.code().0));
    }
    pump_messages();
    let _ = unsafe { UnhookWinEvent(hook) };
    let frontmost_after = foreground_pid();
    println!(
        "{{\"windowId\":{window_id},\"ownerPid\":{owner_pid},\"width\":{},\"height\":{},\"requestedDip\":{{\"width\":{width},\"height\":{height}}},\
\"dpi\":{dpi},\"scale\":{},\"windowRect\":{},\"frame\":{},\"client\":{},\"frontmostBefore\":{frontmost_before},\"frontmostAfter\":{frontmost_after},\
\"targetActivatedDuringCapture\":{},\"onScreen\":{on_screen},\"borderless\":{}}}",
        bitmap.width, bitmap.height, f64::from(dpi) / 96.0, rect_json(&window_rect), rect_json(&frame), rect_json(&client),
        TARGET_ACTIVATED.load(Ordering::SeqCst), bitmap.borderless,
    );
}
