import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { HOST_FRAME_URL } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { DEFAULT_TOUR_STATE } from "../../../shared/tour-contract.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

const channels = CHANNELS.tour;
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const defaultSession = {};
const warn = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (component: string) => component === "tour-ipc"
      ? { ...actual.createLogger(component), warn }
      : actual.createLogger(component),
  };
});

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
  warn.mockClear();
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

// The older reader at 4cc40f27a normalizes only the three v1 fields before applying its boot gate.
function legacyReaderHasSeenWelcome(): boolean {
  if (!existsSync(statePath)) return false;
  const { completedScenarios, lastSeenScenario, dismissedAt } = JSON.parse(readFileSync(statePath, "utf8"));
  return (Array.isArray(completedScenarios) && completedScenarios.every((entry) => typeof entry === "string") &&
    completedScenarios.includes("first-boot-essentials")) ||
    (lastSeenScenario === "first-boot-essentials" && typeof dismissedAt === "string");
}

describe("tour IPC handlers", () => {
  it("returns the default for a missing file", async () => {
    expect(await invoke(channels.getState)).toEqual({ ok: true, state: DEFAULT_TOUR_STATE, stateExists: false, settled: false });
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
    expect(await invoke(channels.getState)).toEqual({ ...complete as object, stateExists: true, settled: true });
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
      settled: false,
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
    mkdirSync(statePath, { recursive: true });
    expect(await invoke(channels.getState)).toMatchObject({ ok: false, error: "read-failed" });
    expect(readFeatures).toHaveBeenCalledExactlyOnceWith("features");
    readFeatures.mockReturnValue({ onboardingCompleted: true });
    rmdirSync(statePath);
    const imported = await invoke(channels.getState);
    expect(imported).toEqual({
      ok: true,
      stateExists: true,
      settled: true,
      state: {
        ...DEFAULT_TOUR_STATE,
        scenarios: { "welcome-v1": { seenAt: expect.any(String), completedAt: expect.any(String) } },
      },
    });
    expect(await invoke(channels.getState)).toEqual(imported);
    expect(readFeatures.mock.calls).toEqual([["features"], ["features"], ["features"]]);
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
    expect(await invoke(channels.getState)).toMatchObject({ ok: false, error: "read-failed", settled: true });
    expect(readFileSync(statePath, "utf8")).toBe(legacy);
    expect(existsSync(v2Path)).toBe(false);
  });

  it("fails the mutation when the first mirror write fails and allows retry", async () => {
    const open = fs.open;
    const failMirror = vi.spyOn(fs, "open").mockImplementation((path, ...args) => {
      if (String(path).startsWith(`${statePath}.`)) return Promise.reject(new Error("Legacy staging failed"));
      return open(path, ...args);
    });
    expect(await invoke(channels.markComplete, { scenarioId: "welcome-v1" })).toMatchObject({ ok: false, error: "write-failed" });
    expect(existsSync(statePath)).toBe(false);
    expect(existsSync(v2Path)).toBe(false);
    failMirror.mockRestore();

    expect(await invoke(channels.markComplete, { scenarioId: "welcome-v1" })).toMatchObject({ ok: true });
    expect(legacyReaderHasSeenWelcome()).toBe(true);
  });

  it.each([channels.markComplete, channels.dismiss])(
    "publishes the outcome to the old reader before an interruption at v2 commit (%s)", async (channel) => {
      const rename = fs.rename;
      const stopAtV2 = vi.spyOn(fs, "rename").mockImplementation((from, to) =>
        to === v2Path ? Promise.reject(new Error("Interrupted before v2 commit")) : rename(from, to));
      expect(await invoke(channel, { scenarioId: "welcome-v1" })).toMatchObject({ ok: false, error: "write-failed" });
      expect(existsSync(v2Path)).toBe(false);
      expect(legacyReaderHasSeenWelcome()).toBe(true);
      stopAtV2.mockRestore();
      expect(await invoke(channels.getState)).toMatchObject({ ok: true, settled: true });
      expect(existsSync(v2Path)).toBe(true);
    },
  );

  it("repairs a historical v2-first interruption after demonstrating the immediate downgrade gap", async () => {
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, JSON.stringify({
      ...DEFAULT_TOUR_STATE,
      scenarios: { "welcome-v1": { completedAt: "2026-01-01T00:00:00.000Z" } },
    }));
    expect(legacyReaderHasSeenWelcome()).toBe(false);
    expect(await invoke(channels.getState)).toMatchObject({ ok: true, settled: true });
    expect(legacyReaderHasSeenWelcome()).toBe(true);
  });

  const sessionFile = "11111111-1111-4111-8111-111111111111.jsonl";
  it.each([
    ["main", `sessions/${sessionFile}`],
    ["routine", `sessions/${sessionFile}`],
    ["side-chat", `side-chat/sessions/${sessionFile}`],
    ["subagent and work-board conversations", `subagent/sessions/${sessionFile}`],
    ["work-board run transcript", `work-board/sessions/1/${sessionFile}`],
  ])("settles and persists %s history without loading the transcript", async (_family, relativePath) => {
    const transcript = join(tempDir, relativePath);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "Unreadable as a transcript", { mode: 0o000 });
    const expected = {
      ok: true, settled: true,
      state: { scenarios: { "welcome-v1": { completedAt: expect.any(String), source: "inferred" } } },
    };
    expect(await invoke(channels.getState)).toMatchObject(expected);
    expect(JSON.parse(readFileSync(v2Path, "utf8"))).toMatchObject(expected.state);
    expect(legacyReaderHasSeenWelcome()).toBe(true);
    const probe = vi.spyOn(fs, "opendir");
    expect(await invoke(channels.getState)).toMatchObject(expected);
    expect(probe).not.toHaveBeenCalled();
  });

  it("reports unknown history when a session directory cannot be opened", async () => {
    writeFileSync(join(tempDir, "sessions"), "Not a directory");
    expect(await invoke(channels.getState)).toMatchObject({ ok: false, error: "read-failed", settled: false });
    expect(await invokeFrom(secondWin, channels.getState)).toMatchObject({ ok: false, settled: false });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Unable to check prior conversation usage; automatic Welcome skipped");
    expect(existsSync(v2Path)).toBe(false);
  });

  it("uses directory entries for a large archive and recovers inferred settlement after a v2 commit failure", async () => {
    const sessions = join(tempDir, "sessions");
    mkdirSync(sessions);
    for (let index = 0; index < 512; index += 1) {
      writeFileSync(join(sessions, `11111111-1111-4111-8111-${String(index).padStart(12, "0")}.jsonl`), "{");
    }
    const directoryProbe = vi.spyOn(fs, "opendir");
    const readFile = vi.spyOn(fs, "readFile");
    const rename = fs.rename;
    const stopAtV2 = vi.spyOn(fs, "rename").mockImplementation((from, to) =>
      to === v2Path ? Promise.reject(new Error("Interrupted before v2 commit")) : rename(from, to));
    expect(await invoke(channels.getState)).toMatchObject({ ok: false, error: "read-failed", settled: true });
    expect(directoryProbe).toHaveBeenCalledExactlyOnceWith(sessions);
    expect(readFile.mock.calls.some(([path]) => String(path).endsWith(".jsonl"))).toBe(false);
    expect(legacyReaderHasSeenWelcome()).toBe(true);
    expect(existsSync(v2Path)).toBe(false);
    stopAtV2.mockRestore();
    directoryProbe.mockClear();
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, settled: true,
      state: { scenarios: { "welcome-v1": { completedAt: expect.any(String), source: "inferred" } } },
    });
    expect(directoryProbe).not.toHaveBeenCalled();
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
