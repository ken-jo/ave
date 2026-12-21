import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

interface TestWindow {
  readonly child: ChildProcess;
  readonly hwnd: number;
  readonly pid: number;
  readonly client: { x: number; y: number; width: number; height: number };
  readonly events: { event: string; x?: number; y?: number; code?: number; active?: boolean }[];
}

export interface OsInputProofCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: unknown;
}

function openTestWindow(executable: string, args: readonly string[]): Promise<TestWindow> {
  const child = spawn(executable, [...args], { stdio: ["ignore", "pipe", "inherit"], windowsHide: false });
  return new Promise((resolve, reject) => {
    const events: TestWindow["events"] = [];
    let opened = false;
    child.once("error", reject);
    child.once("exit", (code) => { if (!opened) reject(new Error(`Test window exited early (${code})`)); });
    createInterface({ input: child.stdout ?? process.stdin }).on("line", (line) => {
      const value = JSON.parse(line);
      if (opened) events.push(value);
      else {
        opened = true;
        resolve({ child, events, ...value });
      }
    });
  });
}

/**
 * Proves `ave-os-input` on plain test windows of its own (no Ave or Electron): every refusal delivers nothing, moves land on
 * exact physical pixels, an OS click lands at the expected client point and activates the window, and typed text arrives
 * in that window. It moves the real cursor and takes the keyboard focus, so the desktop must be idle.
 */
export async function proveOsInputHelper(helper: string, testWindow: string): Promise<OsInputProofCheck[]> {
  const checks: OsInputProofCheck[] = [];
  const check = (name: string, ok: boolean, detail?: unknown) => { checks.push({ name, ok, detail }); };
  const run = (...args: (string | number)[]) => {
    const result = spawnSync(helper, args.map(String), { encoding: "utf8", windowsHide: true });
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  };
  const main = await openTestWindow(testWindow, ["60"]);
  const windows = [main];
  try {
    const { hwnd, pid, client } = main;
    const cover = await openTestWindow(testWindow, ["--cover", String(client.x + 150), String(client.y + 80), "60"]);
    windows.push(cover);
    await delay(300);

    const query = run("query", hwnd, pid);
    check("query reports the client area in physical pixels",
      query.status === 0 && JSON.stringify(JSON.parse(query.stdout).client) === JSON.stringify(client), query);
    check("a wrong owner pid is refused", run("query", hwnd, pid + 1).status === 3);
    check("a window of another process is refused", run("move", cover.hwnd, pid, cover.client.x + 10, cover.client.y + 10).status === 3);
    check("a point outside the client area is refused", run("move", hwnd, pid, client.x - 3, client.y + 10).status === 3);
    check("a point covered by another window is refused", run("move", hwnd, pid, client.x + 160, client.y + 90).status === 3);
    const before = JSON.parse(run("foreground").stdout) as { hwnd: number };
    check("typing is refused while another window holds the keyboard focus",
      before.hwnd !== hwnd && run("type", hwnd, pid, "--", "NOPE").status === 3, before);

    const pixels = [[0, 0], [client.width - 1, 0], [0, client.height - 1], [client.width - 1, client.height - 1], [17, 290], [431, 3], [60, 250]];
    const missed = pixels.filter(([dx = 0, dy = 0]) =>
      run("move", hwnd, pid, client.x + dx, client.y + dy).stdout !== `{"cursor":{"x":${client.x + dx},"y":${client.y + dy}}}`);
    check("moves land exactly on the client corners and interior pixels", missed.length === 0, { missed });

    check("a move to the click point succeeds", run("move", hwnd, pid, client.x + 123, client.y + 45).status === 0);
    check("the click is delivered", run("click", hwnd, pid).status === 0);
    await delay(300);
    const down = main.events.find((event) => event.event === "down");
    check("the click lands at the expected client point", down?.x === 123 && down?.y === 45, down);
    check("the OS click activates the window", main.events.some((event) => event.event === "activate" && event.active));
    const after = JSON.parse(run("foreground").stdout) as { hwnd: number; pid: number };
    check("foreground reports the clicked window", after.hwnd === hwnd && after.pid === pid, after);
    check("typing is delivered", run("type", hwnd, pid, "--clearmodifiers", "--delay", "4", "--", "PAGEKEYS").status === 0);
    await delay(300);
    const typed = String.fromCharCode(...main.events.flatMap((event) => event.event === "char" && event.code !== undefined ? [event.code] : []));
    check("the keystrokes arrive in that window", typed === "PAGEKEYS", { typed });
    check("the cover window received no input", cover.events.length === 0, cover.events);
    return checks;
  } finally {
    for (const window of windows) window.child.kill();
  }
}
