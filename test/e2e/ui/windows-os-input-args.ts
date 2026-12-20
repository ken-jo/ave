/** Screen rectangle; DIPs for Electron bounds, physical pixels for the helper's client area. */
export interface ScreenRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What `ave-os-input query` reports about the owner window. */
export interface WindowsClientArea {
  readonly client: ScreenRect;
  readonly dpi: number;
}

/** The xdotool subset the os-focus specs drive. */
export type OsInputCommand =
  | { readonly kind: "getwindowfocus" }
  | { readonly kind: "mousemove"; readonly x: number; readonly y: number }
  | { readonly kind: "click" }
  | { readonly kind: "type"; readonly delay: number | undefined; readonly clearModifiers: boolean; readonly text: string }
  | { readonly kind: "windowraise"; readonly window: string }
  | { readonly kind: "windowfocus"; readonly window: string };

const INTEGER = /^-?\d+$/u;

function unsupported(args: readonly string[]): never {
  throw new Error(`Unsupported OS input command on Windows: ${JSON.stringify(args)}`);
}

/** Parses exactly the xdotool argument shapes the os-focus specs use; anything else is refused. */
export function parseOsInputArgs(args: readonly string[]): OsInputCommand {
  const [name, ...rest] = args;
  if (name === "getwindowfocus" && rest.length === 0) return { kind: "getwindowfocus" };
  if (name === "mousemove" && rest.length === 3 && rest[0] === "--sync" && INTEGER.test(rest[1] ?? "") && INTEGER.test(rest[2] ?? "")) {
    return { kind: "mousemove", x: Number(rest[1]), y: Number(rest[2]) };
  }
  if (name === "click" && rest.length === 1 && rest[0] === "1") return { kind: "click" };
  if (name === "windowraise" && rest.length === 1 && /^\d+$/u.test(rest[0] ?? "")) return { kind: "windowraise", window: rest[0] ?? "" };
  if (name === "windowfocus" && rest.length === 2 && rest[0] === "--sync" && /^\d+$/u.test(rest[1] ?? "")) {
    return { kind: "windowfocus", window: rest[1] ?? "" };
  }
  if (name === "type") {
    let delay: number | undefined;
    let clearModifiers = false;
    for (let index = 0; index < rest.length; index++) {
      const option = rest[index];
      if (option === "--" && index === rest.length - 2) return { kind: "type", delay, clearModifiers, text: rest[index + 1] ?? "" };
      if (option === "--clearmodifiers") clearModifiers = true;
      else if (option === "--delay" && /^\d+$/u.test(rest[index + 1] ?? "")) delay = Number(rest[++index]);
      else break;
    }
  }
  return unsupported(args);
}

/**
 * Maps a screen point in DIPs inside the owner's content area to physical screen pixels: its offset from the content
 * origin, scaled by the window's DPI, from the client area's physical origin. Electron's content area is the window's
 * client area, so their sizes must agree at that scale.
 */
export function windowsPhysicalPoint(point: { x: number; y: number }, content: ScreenRect, window: WindowsClientArea): { x: number; y: number } {
  const scale = window.dpi / 96;
  if (!(scale > 0)) throw new Error(`Invalid window DPI ${window.dpi}`);
  if (Math.abs(window.client.width - content.width * scale) > 1 || Math.abs(window.client.height - content.height * scale) > 1) {
    throw new Error(`Client area ${JSON.stringify(window.client)} does not match content bounds ${JSON.stringify(content)} at scale ${scale}`);
  }
  const physical = {
    x: window.client.x + Math.round((point.x - content.x) * scale),
    y: window.client.y + Math.round((point.y - content.y) * scale),
  };
  const { client } = window;
  if (physical.x < client.x || physical.y < client.y || physical.x >= client.x + client.width || physical.y >= client.y + client.height) {
    throw new Error(`Point ${JSON.stringify(point)} maps to ${JSON.stringify(physical)}, outside the client area ${JSON.stringify(client)}`);
  }
  return physical;
}

/** The `ave-os-input` arguments for one command on the owner window; raising and focusing go through Electron instead. */
export function windowsOsInputArgv(command: OsInputCommand, owner: { hwnd: string; pid: number }, physical?: { x: number; y: number }): string[] {
  const target = [owner.hwnd, String(owner.pid)];
  switch (command.kind) {
    case "getwindowfocus":
      return ["foreground"];
    case "mousemove":
      if (!physical) throw new Error("A Windows pointer move needs its physical point");
      return ["move", ...target, String(physical.x), String(physical.y)];
    case "click":
      return ["click", ...target];
    case "type":
      return ["type", ...target, ...(command.delay === undefined ? [] : ["--delay", String(command.delay)]),
        ...(command.clearModifiers ? ["--clearmodifiers"] : []), "--", command.text];
    case "windowraise":
    case "windowfocus":
      throw new Error(`${command.kind} is delivered through Electron on Windows`);
  }
}
