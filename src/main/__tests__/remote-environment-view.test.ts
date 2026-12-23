import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ windows: [] as unknown[], cleared: vi.fn(async () => undefined), fromPartition: vi.fn() }));

vi.mock("electron", () => ({
  session: { fromPartition: electron.fromPartition },
  get BrowserWindow() { return ViewWindow; },
}));

import { createRemoteEnvironmentViews } from "../remote-environment-view.js";

let loads: (url: string) => Promise<void>;

class ViewWindow extends EventEmitter {
  readonly webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  readonly show = vi.fn();
  readonly loadURL = vi.fn((url: string) => loads(url));
  private gone = false;
  constructor() {
    super();
    electron.windows.push(this);
  }
  isDestroyed() { return this.gone; }
  destroy() {
    this.gone = true;
    this.emit("closed");
  }
}

const shown = () => electron.windows as ViewWindow[];
const URL_THERE = "https://office.example.ts.net/environment/enter?ticket=t";

beforeEach(() => {
  electron.windows.length = 0;
  loads = async () => undefined;
  electron.cleared.mockClear();
  electron.fromPartition.mockReturnValue({ setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), clearStorageData: electron.cleared });
});

describe("the window that shows an opened computer", () => {
  const views = () => createRemoteEnvironmentViews({ open: async () => ({ ok: true, name: "office", url: URL_THERE }) });

  it("stays on that computer's screen", async () => {
    await expect(views().open("p1")).resolves.toEqual({ ok: true });
    const kept = (url: string) => {
      const event = { preventDefault: vi.fn() };
      shown()[0]?.webContents.emit("will-navigate", event, url);
      return event.preventDefault.mock.calls.length === 0;
    };
    expect(kept("https://office.example.ts.net/environment/")).toBe(true);
    expect(["https://office.example.ts.net/tailnet/v4/", "https://elsewhere.example.test/environment/", "file:///etc/hosts", "no address"].map(kept))
      .toEqual([false, false, false, false]);
  });

  it("keeps its store in memory and opens the same window again", async () => {
    const open = views();
    await open.open("p1");
    await open.open("p1");
    expect(shown()).toHaveLength(1);
    expect(electron.fromPartition.mock.lastCall?.[0]).not.toContain("persist:");
  });

  it("closes and clears its store once the computer is no longer paired", async () => {
    const open = views();
    await open.open("p1");
    open.keep(["p1"]);
    expect(shown()[0]?.isDestroyed()).toBe(false);
    open.keep([]);
    expect(shown()[0]?.isDestroyed()).toBe(true);
    expect(electron.cleared).toHaveBeenCalledOnce();
  });

  it("leaves no window behind when the computer does not answer", async () => {
    loads = async () => { throw new Error("ERR_CONNECTION_REFUSED"); };
    await expect(views().open("p1")).resolves.toEqual({ ok: false, error: "no-answer" });
    expect(shown()[0]?.isDestroyed()).toBe(true);
  });
});
