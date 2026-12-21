# windows-os-input

Test-only helper for the OS-input steps of the os-focus UI specs on Windows (`test/e2e/ui/windows-os-input.ts`). It is
never packaged. It sends real pointer and keyboard input with `SendInput`. The specs' xdotool commands map onto it, and
the osascript click and keystroke steps use the same commands.

Every command except `foreground` takes `<hwnd> <owner-pid>`. It refuses (exit 3) unless the window is a visible,
restored top-level window of that process. The process is per-monitor DPI aware (v2), so every coordinate is in physical
screen pixels.

- `foreground`: the foreground top-level window and its process.
- `query <hwnd> <pid>`: the client area in screen pixels, `GetDpiForWindow`, and whether the window is in the foreground.
- `move <hwnd> <pid> <x> <y>`: an absolute virtual-desktop move. It refuses a point outside the client area or covered by
  another window, then waits until `GetCursorPos` reports that exact pixel.
- `click <hwnd> <pid>`: a left press and release at the cursor, with the same point checks.
- `type <hwnd> <pid> [--delay <ms>] [--clearmodifiers] -- <text>`: `KEYEVENTF_UNICODE` key events, which do not depend on
  the keyboard layout or IME. It refuses unless the window holds the keyboard focus, checked before every character.
  If a modifier key is held, it refuses unless `--clearmodifiers` is given, which releases the modifiers and restores them
  afterwards.

`ave-os-input-test-window` (`fixture` feature) is a plain window. It prints its client area, then one JSON line per left
button press (client coordinates), character and activation. It is used to prove the helper standalone. `--cover <x> <y>`
shows a topmost 200x200 window instead, to prove that a covered point is refused.

Build: `node scripts/build-windows-os-input.mjs [--test-builds] [--fetch]`. It uses the pinned toolchain and builds
`--locked --offline` into `.cache/windows-os-input/`. The specs build it with `--if-stale` semantics on first use.
`--fetch` first runs `cargo fetch --locked`, for a machine with an empty registry cache.

Dependencies: `windows-sys` 0.61.2 and `windows-link` 0.2.1, both `MIT OR Apache-2.0`.
