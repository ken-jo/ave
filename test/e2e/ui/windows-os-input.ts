import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ElectronApplication } from "playwright";
import { buildWindowsOsInput } from "../../../scripts/build-windows-os-input.mjs";
import { electronMainPid } from "./electron-main-pid.js";
import { REPO_ROOT } from "./seeded-electron.js";
import { parseOsInputArgs, type WindowsClientArea, windowsOsInputArgv, windowsPhysicalPoint } from "./windows-os-input-args.js";

const run = promisify(execFile);
let helperExecutable: string | undefined;

/**
 * Windows backend for the OS input the os-focus specs drive with osascript or xdotool: the same xdotool commands, delivered
 * as real input by `ave-os-input` (SendInput) to one window of the test's Electron process. Pointer points are DIP screen
 * coordinates, as on the other platforms; raising and focusing go through Electron, like the specs' other Windows paths.
 */
export async function windowsOsInput(app: ElectronApplication, windowId: number): Promise<(args: readonly string[]) => Promise<string>> {
  if (!helperExecutable) {
    const build = buildWindowsOsInput({ root: REPO_ROOT, ifStale: true });
    assert(build, "The Windows OS input helper is unavailable");
    helperExecutable = build.helper;
  }
  const helper = helperExecutable;
  const owner = await app.evaluate(({ BaseWindow }, id) => {
    const window = BaseWindow.fromId(id);
    if (!window || window.isDestroyed()) throw new Error("OS input owner window unavailable");
    return { pid: process.pid, hwnd: String(window.getNativeWindowHandle().readUInt32LE(0)) };
  }, windowId);
  assert.equal(owner.pid, await electronMainPid(app), "OS input targets only the test's Electron process");
  const call = async (args: readonly string[]) => (await run(helper, [...args])).stdout.trim();
  const foreground = async () => (JSON.parse(await call(["foreground"])) as { hwnd: number }).hwnd;
  return async (args) => {
    const command = parseOsInputArgs(args);
    switch (command.kind) {
      case "getwindowfocus":
        return String(await foreground());
      case "windowraise":
      case "windowfocus": {
        assert.equal(command.window, owner.hwnd, "OS input raises only the test's Electron window");
        await app.evaluate(({ app: electronApp, BaseWindow }, input) => {
          const window = BaseWindow.fromId(input.windowId);
          if (!window) throw new Error("OS input owner window unavailable");
          window.moveTop();
          if (input.focus) {
            electronApp.focus({ steal: true });
            window.focus();
          }
        }, { windowId, focus: command.kind === "windowfocus" });
        if (command.kind === "windowfocus") {
          for (let attempt = 0; String(await foreground()) !== owner.hwnd; attempt++) {
            if (attempt >= 100) throw new Error(`Window ${owner.hwnd} did not become the foreground window`);
            await delay(50);
          }
        }
        return "";
      }
      case "mousemove": {
        const window = JSON.parse(await call(["query", owner.hwnd, String(owner.pid)])) as WindowsClientArea;
        const { content, pixelsPerDip } = await app.evaluate(({ BaseWindow, screen }, id) => {
          const target = BaseWindow.fromId(id);
          if (!target) throw new Error("OS input owner window unavailable");
          return {
            content: target.getContentBounds(),
            pixelsPerDip: screen.getDisplayMatching(target.getBounds()).scaleFactor,
          };
        }, windowId);
        await call(windowsOsInputArgv(command, owner, windowsPhysicalPoint(command, content, window, pixelsPerDip)));
        return "";
      }
      case "click":
      case "type":
        await call(windowsOsInputArgv(command, owner));
        return "";
    }
  };
}
