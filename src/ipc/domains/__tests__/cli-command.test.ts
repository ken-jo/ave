import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import type { CliCommandDeps } from "../../../main/cli-command-install.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
}));

const activeIntent = { inputOrigin: "user-keyboard", userActivation: true };
const writes: string[] = [];

function fakeDeps(): CliCommandDeps {
  const files = new Map<string, string>();
  let path = "C:\\tools";
  return {
    platform: "win32",
    execPath: "C:\\Program Files\\Ave\\Ave.exe",
    cliEntryPath: "C:\\Program Files\\Ave\\resources\\app.asar\\dist\\src\\main\\ave-cli.js",
    shimDir: "C:\\Users\\alice\\AppData\\Local\\Ave\\bin",
    fs: {
      readText: (file) => files.get(file) ?? null,
      writeText: (file, text) => {
        writes.push(`write ${file}`);
        files.set(file, text);
      },
      remove: (file) => {
        writes.push(`remove ${file}`);
        files.delete(file);
      },
      isDirectory: () => true,
      removeEmptyDir: () => {},
    },
    userPath: {
      read: () => ({ value: path, type: "REG_EXPAND_SZ" }),
      write: (value) => {
        writes.push(`path ${value}`);
        path = value;
      },
      remove: () => {
        writes.push("path deleted");
      },
      broadcast: () => {
        writes.push("broadcast");
        return true;
      },
    },
    expand: (value) => value.replace(/%LOCALAPPDATA%/giu, "C:\\Users\\alice\\AppData\\Local"),
  };
}

function handler(channel: string) {
  const found = handlers.get(channel);
  if (!found) throw new Error(`Missing IPC handler: ${channel}`);
  return found;
}

async function register(deps = fakeDeps()) {
  const { registerCliCommandHandlers } = await import("../cli-command.js");
  registerCliCommandHandlers(async () => deps);
  const contents = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false });
  testSurface(contents);
  securitySettingsGestures.observe(contents as never);
  return { contents, event: { sender: contents, senderFrame: contents.mainFrame } };
}

beforeEach(() => {
  handlers.clear();
  writes.length = 0;
});

describe("ave command install IPC", () => {
  it("holds removal until the pending install publishes its PATH record", async () => {
    const publishing = deferred<void>();
    const release = deferred<void>();
    const remove = vi.fn();
    const { contents, event } = await register({
      ...fakeDeps(),
      pathRecord: {
        readText: () => null,
        writeText: () => { publishing.resolve(); return release.promise; },
        remove,
      },
    });
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    const install = handler(CHANNELS.cliCommand.install)(event, { intent: activeIntent });
    await publishing.promise;
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    const uninstall = handler(CHANNELS.cliCommand.remove)(event, { intent: activeIntent });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(remove).not.toHaveBeenCalled();
    release.resolve();
    expect(await install).toMatchObject({ ok: true });
    expect(await uninstall).toMatchObject({ ok: true });
    expect(remove).toHaveBeenCalledOnce();
  });

  it("installs and removes on a click in the app window and spends the click", async () => {
    const { contents, event } = await register();
    expect(await handler(CHANNELS.cliCommand.status)(event)).toMatchObject({ state: "not-installed" });
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    expect(await handler(CHANNELS.cliCommand.install)(event, { intent: activeIntent })).toMatchObject({ ok: true, status: { state: "installed" } });
    expect(await handler(CHANNELS.cliCommand.remove)(event, { intent: activeIntent })).toEqual({ ok: false, error: "user-keyboard-required" });
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    expect(await handler(CHANNELS.cliCommand.remove)(event, { intent: activeIntent })).toMatchObject({ ok: true, status: { state: "not-installed" } });
    expect(writes.filter((entry) => entry.startsWith("write") || entry.startsWith("remove"))).toHaveLength(2);
  });

  it("refuses a call without a native gesture and writes nothing", async () => {
    const { contents, event } = await register();
    expect(await handler(CHANNELS.cliCommand.install)(event, { intent: activeIntent })).toEqual({ ok: false, error: "user-keyboard-required" });
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    expect(await handler(CHANNELS.cliCommand.install)(event, { intent: { inputOrigin: "user-keyboard", userActivation: false } }))
      .toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await handler(CHANNELS.cliCommand.remove)(event, {})).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(writes).toEqual([]);
  });

  it("refuses a sender that is not the app's own top frame", async () => {
    const { contents, event } = await register();
    contents.emit("before-mouse-event", {}, { type: "mouseUp" });
    const remote = { sender: contents, senderFrame: { url: "https://example.com/" } };
    const child = { sender: contents, senderFrame: { ...hostFrameEvent().senderFrame } };
    for (const bad of [remote, child, { sender: contents }]) {
      expect(await handler(CHANNELS.cliCommand.status)(bad)).toEqual({ ok: false, error: "unauthorized-frame" });
      expect(await handler(CHANNELS.cliCommand.install)(bad, { intent: activeIntent })).toEqual({ ok: false, error: "unauthorized-frame" });
      expect(await handler(CHANNELS.cliCommand.remove)(bad, { intent: activeIntent })).toEqual({ ok: false, error: "unauthorized-frame" });
    }
    expect(writes).toEqual([]);
    expect(await handler(CHANNELS.cliCommand.install)(event, { intent: activeIntent })).toMatchObject({ ok: true });
  });

  it("reports an unsupported platform when its dependencies cannot be built", async () => {
    const { registerCliCommandHandlers } = await import("../cli-command.js");
    registerCliCommandHandlers(async () => {
      throw new Error("no location");
    });
    const event = { sender: new EventEmitter(), senderFrame: hostFrameEvent().senderFrame };
    Object.assign(event.sender, { mainFrame: event.senderFrame });
    expect(await handler(CHANNELS.cliCommand.status)(event)).toEqual({ state: "unsupported", location: "" });
  });
});

describe("ave command install module graph", () => {
  it("loads the registry binding only on demand", async () => {
    const { build } = await import("esbuild");
    const result = await build({
      absWorkingDir: process.cwd(), entryPoints: ["src/ipc/domains/cli-command.ts"], outdir: ".cache/cli-command-probe",
      write: false, metafile: true, bundle: true, splitting: true, format: "esm", platform: "node", packages: "external", logLevel: "silent",
    });
    const inputs = result.metafile.inputs;
    const eager = new Set<string>();
    const pending = ["src/ipc/domains/cli-command.ts"];
    const lazy: string[] = [];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (eager.has(current)) continue;
      eager.add(current);
      for (const imported of inputs[current]?.imports ?? []) {
        if (imported.kind === "dynamic-import") lazy.push(imported.path);
        else if (!imported.external) pending.push(imported.path);
      }
    }
    expect([...eager].filter((path) => path.endsWith("windows-user-path.ts"))).toEqual([]);
    expect(lazy).toContain("src/main/windows-user-path.ts");
  }, 60_000);
});
