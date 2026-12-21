# windows-window-capture

Test-only helper for the native window capture UI specs (`test/e2e/ui/native-window-capture.ts`) on Windows. It is
never packaged.

`ave-window-capture <hwnd> <owner-pid> <dip-width> <dip-height> <out.png>` captures one top-level window with
Windows.Graphics.Capture. The capture is the window's DWM composite, including Electron's composited child views. It
works for windows that are covered or inactive, and never activates the target. The PNG and the JSON report are in
physical pixels:

- `windowRect`: the outer `GetWindowRect` rectangle, including any invisible resize borders.
- `frame`: the visible frame from `DWMWA_EXTENDED_FRAME_BOUNDS`. This is the image.
- `client`: the client area.
- `scale`: `GetDpiForWindow / 96`.
- `borderless`: whether the OS accepted capture without the on-screen yellow border. The border is never drawn into the frames.

The helper refuses a handle owned by any process other than `<owner-pid>`. It records the foreground process before and
after the capture, and whether the owner was activated during it (`EVENT_SYSTEM_FOREGROUND`). `--preflight` reports
`GraphicsCaptureSession.IsSupported()`.

`ave-window-capture-test-window` (`fixture` feature) is a plain window with known colour regions, used to prove the
capture standalone. The variants are `--unaware`, `--cover` (a topmost grey window, to prove covered capture) and `--frameless` (the client area is the whole window, like Ave's Windows main window).

Build: `node scripts/build-windows-window-capture.mjs [--test-builds] [--fetch]`. It builds with the pinned toolchain,
`--locked --offline`, into `.cache/windows-window-capture/`. `--fetch` first runs `cargo fetch --locked` for a runner
with an empty registry cache.

Dependencies: `windows` 0.62.2 and its locked dependencies, all `MIT OR Apache-2.0`. `unicode-ident` also carries
`Unicode-3.0`.
