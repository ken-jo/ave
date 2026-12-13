import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HOST_FRAME_URL } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { DEFAULT_TOUR_STATE } from "../../../shared/tour-contract.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

const channels = CHANNELS.tour;
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const defaultSession = {};

vi.mock("electron", () => ({
  session: { defaultSession },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
  },
}));

function makeFakeWindow() {
  return {
    isDestroyed: () => false,
    webContents: {
      send: vi.fn(),
      getType: () => "window",
      isDestroyed: () => false,
      session: defaultSession,
      mainFrame: { url: HOST_FRAME_URL, isDestroyed: () => false, detached: false },
    },
  };
}

type FakeWindow = ReturnType<typeof makeFakeWindow>;

function invokeFrom(window: FakeWindow, channel: string, payload?: unknown, senderFrame = window.webContents.mainFrame) {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing handler for ${channel}`);
  return Promise.resolve(handler({ sender: window.webContents, senderFrame }, payload));
}

let tempDir: string;
let statePath: string;
let v2Path: string;
let prevAveHome: string | undefined;
let win: FakeWindow;
let secondWin: FakeWindow;
let readFeatures: ReturnType<typeof vi.fn<() => { onboardingCompleted: boolean }>>;

beforeEach(async () => {
  handlers.clear();
  vi.resetModules();
  prevAveHome = process.env.AVE_HOME;
  tempDir = mkdtempSync(join(tmpdir(), "ave-tour-ipc-"));
  statePath = join(tempDir, "onboarding", "tour-state.json");
  v2Path = join(tempDir, "onboarding", "tour-state.v2.json");
  process.env.AVE_HOME = tempDir;
  win = makeFakeWindow();
  secondWin = makeFakeWindow();
  readFeatures = vi.fn(() => ({ onboardingCompleted: false }));
  const { registerTourHandlers } = await import("../tour.js");
  registerTourHandlers({
    settingsService: { get: readFeatures },
    getMainWindow: () => win,
    getAppWindows: () => [win, secondWin],
  } as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevAveHome === undefined) {
    delete process.env.AVE_HOME;
  } else {
    process.env.AVE_HOME = prevAveHome;
  }
  await cleanupTmpDir(tempDir);
});

function invoke(channel: string, payload?: unknown) {
  return invokeFrom(win, channel, payload);
}

describe("tour IPC handlers", () => {
  it("returns the default for a missing file", async () => {
    expect(await invoke(channels.getState)).toEqual({ ok: true, state: DEFAULT_TOUR_STATE, stateExists: false });
    expect(existsSync(statePath)).toBe(false);
  });

  it("records a bounded seen timestamp only once and retains it on completion", async () => {
    const payload = { scenarioId: "welcome-v1" };
    const seen = await invoke(channels.markSeen, payload);
    expect(seen).toMatchObject({
      ok: true, state: { scenarios: { "welcome-v1": { seenAt: expect.any(String) } } },
    });
    expect(await invoke(channels.markSeen, payload)).toEqual(seen);

    const complete = await invoke(channels.markComplete, payload);
    expect(complete).toMatchObject({
      ok: true, state: { scenarios: { "welcome-v1": { completedAt: expect.any(String) } } },
    });
    const { state } = complete as { state: typeof DEFAULT_TOUR_STATE };
    expect(state.scenarios["welcome-v1"]?.seenAt).toBe(
      (seen as { state: typeof DEFAULT_TOUR_STATE }).state.scenarios["welcome-v1"]?.seenAt,
    );
    expect(await invoke(channels.getState)).toEqual({ ...complete as object, stateExists: true });
  });

  it("serializes concurrent guide and scenario changes from two windows", async () => {
    const results = await Promise.all([
      invokeFrom(win, channels.dismiss, { scenarioId: "terminal-tab-v1" }),
      invokeFrom(secondWin, channels.dismiss, { scenarioId: "browser-tab-v1" }),
      invokeFrom(win, channels.completeMilestone, { milestoneId: "first-tool-tab" }),
      invokeFrom(secondWin, channels.setGuideHidden, { hidden: true }),
    ]);
    expect(results.every((result) => (result as { ok: boolean }).ok)).toBe(true);
    const result = await invoke(channels.getState);
    expect(result).toEqual({
      ok: true,
      stateExists: true,
      state: {
        ...DEFAULT_TOUR_STATE,
        scenarios: {
          "terminal-tab-v1": { seenAt: expect.any(String), dismissedAt: expect.any(String) },
          "browser-tab-v1": { seenAt: expect.any(String), dismissedAt: expect.any(String) },
        },
        guideHidden: true,
        guideMilestones: { "first-tool-tab": { completedAt: expect.any(String) } },
      },
    });
    expect(await invoke(channels.completeMilestone, { milestoneId: "first-tool-tab" })).toEqual({ ok: true, state: (result as { state: unknown }).state });
    expect(await invoke(channels.setGuideHidden, { hidden: false })).toMatchObject({
      ok: true, state: { guideHidden: false },
    });
  });

  it("starts only in the initiating window and leaves the history untouched", async () => {
    const payload = { scenarioId: "welcome-v1" };
    expect(await invokeFrom(secondWin, channels.start, payload)).toEqual({ ok: true, ...payload });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(secondWin.webContents.send).toHaveBeenCalledExactlyOnceWith(channels.start, payload);
    expect(existsSync(statePath)).toBe(false);
  });

  it("reports when the initiating window cannot receive replay", async () => {
    secondWin.webContents.send.mockImplementationOnce(() => { throw new Error("Window closed"); });
    expect(await invokeFrom(secondWin, channels.start, { scenarioId: "welcome-v1" })).toMatchObject({
      ok: false, error: "start-failed",
    });
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    [channels.getState, undefined],
    [channels.start, { scenarioId: "welcome-v1" }],
    [channels.markSeen, { scenarioId: "welcome-v1" }],
    [channels.markComplete, { scenarioId: "welcome-v1" }],
    [channels.dismiss, { scenarioId: "welcome-v1" }],
    [channels.completeMilestone, { milestoneId: "first-reply" }],
    [channels.setGuideHidden, { hidden: true }],
  ])("refuses foreign, nested, and unregistered senders on %s", async (channel, payload) => {
    const foreign = { ...win.webContents.mainFrame, url: "https://example.invalid" };
    const subframe = { ...win.webContents.mainFrame };
    for (const result of [
      await invokeFrom(win, channel, payload, foreign),
      await invokeFrom(win, channel, payload, subframe),
      await invokeFrom(makeFakeWindow(), channel, payload),
    ]) {
      expect(result).toMatchObject({ ok: false, error: "unauthorized-frame" });
    }
    expect(readFeatures).not.toHaveBeenCalled();
    expect(existsSync(statePath)).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    [channels.start, {}, "invalid-scenario-id"],
    [channels.markComplete, { scenarioId: "" }, "invalid-scenario-id"],
    [channels.start, { scenarioId: "unknown-tour" }, "invalid-scenario-id"],
    [channels.markComplete, { scenarioId: "unknown-tour" }, "invalid-scenario-id"],
    [channels.dismiss, { scenarioId: "unknown-tour" }, "invalid-scenario-id"],
    [channels.markSeen, { scenarioId: "__proto__" }, "invalid-scenario-id"],
    [channels.markSeen, { scenarioId: "x".repeat(1024) }, "invalid-scenario-id"],
    [channels.completeMilestone, { milestoneId: "unknown-milestone" }, "invalid-milestone-id"],
    [channels.setGuideHidden, { hidden: "true" }, "invalid-guide-hidden"],
  ])("rejects an invalid payload on %s before writing", async (channel, payload, error) => {
    expect(await invoke(channel, payload)).toMatchObject({ ok: false, error, message: expect.any(String) });
    expect(readFeatures).not.toHaveBeenCalled();
    expect(existsSync(statePath)).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it("reports a read failure and retries legacy settings import once", async () => {
    readFeatures.mockReturnValue({ onboardingCompleted: true });
    mkdirSync(statePath, { recursive: true });
    expect(await invoke(channels.getState)).toMatchObject({ ok: false, error: "read-failed" });
    expect(readFeatures).not.toHaveBeenCalled();
    rmdirSync(statePath);
    const imported = await invoke(channels.getState);
    expect(imported).toEqual({
      ok: true,
      stateExists: true,
      state: {
        ...DEFAULT_TOUR_STATE,
        scenarios: { "welcome-v1": { seenAt: expect.any(String), completedAt: expect.any(String) } },
      },
    });
    expect(await invoke(channels.getState)).toEqual(imported);
    expect(readFeatures).toHaveBeenCalledExactlyOnceWith("features");
  });

  it("reports a failed legacy import while keeping the original file", async () => {
    const legacy = JSON.stringify({ completedScenarios: ["first-boot-essentials"] });
    mkdirSync(join(tempDir, "onboarding"));
    writeFileSync(statePath, legacy);
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation((path, ...args) => {
      if ([statePath, v2Path].some((file) => String(path).startsWith(`${file}.`))) {
        return Promise.reject(new Error("Staging failed"));
      }
      return open(path, ...args);
    });
    expect(await invoke(channels.getState)).toMatchObject({ ok: false, error: "read-failed", welcomeSettled: true });
    expect(readFileSync(statePath, "utf8")).toBe(legacy);
    expect(existsSync(v2Path)).toBe(false);
  });

  it("repairs a failed legacy mirror from the durable v2 outcome on the next read", async () => {
    const open = fs.open;
    const failMirror = vi.spyOn(fs, "open").mockImplementation((path, ...args) => {
      if (String(path).startsWith(`${statePath}.`)) return Promise.reject(new Error("Legacy staging failed"));
      return open(path, ...args);
    });
    expect(await invoke(channels.markComplete, { scenarioId: "welcome-v1" })).toMatchObject({ ok: true });
    expect(existsSync(statePath)).toBe(false);
    failMirror.mockRestore();

    expect(await invoke(channels.getState)).toMatchObject({ ok: true, stateExists: true });
    expect(JSON.parse(readFileSync(statePath, "utf8")).completedScenarios).toEqual(["first-boot-essentials"]);
  });

  it("reports an atomic write failure, preserves the saved state and allows retry", async () => {
    await invoke(channels.markComplete, { scenarioId: "welcome-v1" });
    const before = readFileSync(v2Path, "utf8");
    const legacyBefore = readFileSync(statePath, "utf8");
    const open = fs.open;
    const writeFailure = vi.spyOn(fs, "open").mockImplementation((path, ...args) => {
      if (String(path).startsWith(`${v2Path}.`)) return Promise.reject(new Error("Staging failed"));
      return open(path, ...args);
    });
    const payload = { scenarioId: "browser-tab-v1" };
    expect(await invoke(channels.dismiss, payload)).toMatchObject({ ok: false, error: "write-failed" });
    expect(readFileSync(v2Path, "utf8")).toBe(before);
    expect(readFileSync(statePath, "utf8")).toBe(legacyBefore);
    writeFailure.mockRestore();
    expect(await invoke(channels.dismiss, payload)).toMatchObject({
      ok: true,
      state: {
        scenarios: {
          "welcome-v1": { completedAt: expect.any(String) },
          "browser-tab-v1": { dismissedAt: expect.any(String) },
        },
      },
    });
  });
});
