import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, readdirSync, rmdirSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { HOST_FRAME_URL } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { DEFAULT_TOUR_STATE, type TourStateResult } from "../../../shared/tour-contract.js";
import { llmVendorSecretKey } from "../../../shared/llm-vendor-defaults.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { AVE_HOME_INPUT_MAX_BYTES } from "../../../shared/ave-home-trust.js";

const channels = CHANNELS.tour;
const FIRST_CLAIM_TOKEN = "00000000-0000-4000-8000-000000000001";
const NEXT_CLAIM_TOKEN = "00000000-0000-4000-8000-000000000002";
const freshDecision = { welcomeOutcome: null, returning: false, autoWelcome: true, releaseProposals: false };
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const defaultSession = {};
const warn = vi.hoisted(() => vi.fn());
const storeWarn = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (component: string) => ({
      ...actual.createLogger(component),
      ...(component === "tour-ipc" && { warn }),
      ...(component === "tour-state" && { warn: storeWarn }),
    }),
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
    webContents: Object.assign(new EventEmitter(), {
      send: vi.fn(),
      getType: () => "window",
      isDestroyed: () => false,
      session: defaultSession,
      mainFrame: { url: HOST_FRAME_URL, isDestroyed: () => false, detached: false },
    }),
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
let readFeatures: ReturnType<typeof vi.fn<(section: string) => { onboardingCompleted: boolean }>>;
let hasStoredSecret: ReturnType<typeof vi.fn<(key: string) => Promise<boolean>>>;
let activeChatRuntime: { kind: string; provider?: string };

beforeEach(async () => {
  handlers.clear();
  warn.mockClear();
  storeWarn.mockClear();
  vi.resetModules();
  prevAveHome = process.env.AVE_HOME;
  tempDir = mkdtempSync(join(tmpdir(), "ave-tour-ipc-"));
  statePath = join(tempDir, "onboarding", "tour-state.json");
  v2Path = join(tempDir, "onboarding", "tour-state.v2.json");
  process.env.AVE_HOME = tempDir;
  win = makeFakeWindow();
  secondWin = makeFakeWindow();
  readFeatures = vi.fn((_section: string) => ({ onboardingCompleted: false }));
  hasStoredSecret = vi.fn(async (_key: string) => false);
  activeChatRuntime = { kind: "api" };
  const { registerTourHandlers } = await import("../tour.js");
  registerTourHandlers({
    settingsService: {
      get: (section: string) => {
        if (section === "llm") return { activeChatRuntime };
        if (section === "marketplace") return { installedProviderPresets: [] };
        return readFeatures(section);
      },
      hasStoredSecret,
    },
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

function expectCorruptBackup(path: string, bytes: Buffer) {
  const name = path.slice(dirname(path).length + 1);
  const backups = readdirSync(dirname(path)).filter((file) => file.startsWith(`${name}.corrupt-`));
  expect(backups).toHaveLength(1);
  expect(readFileSync(join(dirname(path), backups[0]!))).toEqual(bytes);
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
  it.each([channels.markSeen, channels.completeMilestone])(
    "offers Welcome after a partial write via %s", async (channel) => {
      expect(await invoke(channel, { scenarioId: "welcome-v1", milestoneId: "first-tool-tab" })).toMatchObject({ ok: true });
      expect(await invoke(channels.getState)).toMatchObject({
        ok: true, decision: { welcomeOutcome: null, returning: false, autoWelcome: true, releaseProposals: false },
      });
    },
  );

  it("saves a v2 outcome and rebuilds a damaged mirror with one byte-exact backup", async () => {
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, JSON.stringify({
      ...DEFAULT_TOUR_STATE,
      guideHidden: true,
    }));
    const sessions = join(tempDir, "side-chat", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, sessionFile), "");
    const bytes = Buffer.from([0x7b, 0xff]);
    writeFileSync(statePath, bytes);
    for (const sender of [win, secondWin]) {
      expect(await invokeFrom(sender, channels.getState)).toMatchObject({
        ok: true, decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
      });
      expect(readFileSync(statePath)).toEqual(bytes);
    }
    expect(await invoke(channels.markComplete, { scenarioId: "welcome-v1" })).toMatchObject({
      ok: true, state: { guideHidden: true, scenarios: { "welcome-v1": { completedAt: expect.any(String) } } },
    });
    expect(legacyReaderHasSeenWelcome()).toBe(true);
    expectCorruptBackup(statePath, bytes);
  });

  it("releases proposals for damaged v2 and lets Help finish with the readable union", async () => {
    const bytes = Buffer.from("{");
    const dismissedAt = "2026-01-01T00:00:00.000Z";
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, bytes);
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { welcomeOutcome: null, returning: false, autoWelcome: false, releaseProposals: true },
    });
    writeFileSync(statePath, JSON.stringify({ lastSeenScenario: "first-boot-essentials", dismissedAt }));
    expect(await invoke(channels.start, { scenarioId: "welcome-v1" })).toMatchObject({ ok: true });
    expect(await invoke(channels.markComplete, { scenarioId: "welcome-v1" })).toMatchObject({
      ok: true, state: { scenarios: { "welcome-v1": { completedAt: expect.any(String), dismissedAt } } },
    });
    expect(legacyReaderHasSeenWelcome()).toBe(true);
    expect(readFileSync(v2Path)).toEqual(bytes);
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: false, error: "read-failed" });
    expectCorruptBackup(v2Path, bytes);
  });

  describe.each([
    ["Finish", channels.markComplete, "completed"],
    ["Skip", channels.dismiss, "dismissed"],
  ] as const)("%s with a damaged input", (_label, channel, welcomeOutcome) => {
    it.each(["canonical", "mirror"] as const)("tries a new name when %s backup candidates are occupied", async (file) => {
      const path = file === "canonical" ? v2Path : statePath;
      const bytes = Buffer.from("{");
      mkdirSync(dirname(path), { recursive: true });
      if (file === "mirror") writeFileSync(v2Path, JSON.stringify(DEFAULT_TOUR_STATE));
      writeFileSync(path, bytes);
      const base = `${path}.corrupt-${Math.trunc(lstatSync(path).mtimeMs)}`;
      mkdirSync(base);
      writeFileSync(`${base}-1`, "Earlier backup");

      expect(await invoke(channels.getState)).toMatchObject({ ok: true });
      expect(readFileSync(path)).toEqual(bytes);
      expect(await invoke(channel, { scenarioId: "welcome-v1" })).toMatchObject({ ok: true });
      expect(await invoke(channels.getState)).toMatchObject({ ok: true, decision: { welcomeOutcome } });
      expect(legacyReaderHasSeenWelcome()).toBe(true);
      expect(lstatSync(base).isDirectory()).toBe(true);
      expect(readFileSync(`${base}-1`, "utf8")).toBe("Earlier backup");
      expect(readFileSync(`${base}-2`)).toEqual(bytes);
      expect(existsSync(`${base}-3`)).toBe(false);
      expect(storeWarn).not.toHaveBeenCalled();
    });

    it.each(["canonical", "mirror"] as const)("saves when the %s backup write fails", async (file) => {
      const path = file === "canonical" ? v2Path : statePath;
      mkdirSync(dirname(path), { recursive: true });
      if (file === "mirror") writeFileSync(v2Path, JSON.stringify(DEFAULT_TOUR_STATE));
      writeFileSync(path, "{");
      const open = fs.open;
      vi.spyOn(fs, "open").mockImplementation((candidate, ...args) =>
        String(candidate).includes(".corrupt-")
          ? Promise.reject(new Error(`Cannot write ${candidate}`))
          : open(candidate, ...args));

      expect(await invoke(channels.getState)).toMatchObject({ ok: true });
      expect(readFileSync(path, "utf8")).toBe("{");
      expect(await invoke(channel, { scenarioId: "welcome-v1" })).toMatchObject({ ok: true });
      expect(await invoke(channels.getState)).toMatchObject({ ok: true, decision: { welcomeOutcome } });
      expect(legacyReaderHasSeenWelcome()).toBe(true);
      expect(storeWarn).toHaveBeenCalledExactlyOnceWith("Unable to preserve damaged tour state");
    });
  });

  it.each(["canonical", "legacy"])("preserves the damaged %s bytes when the first backup cannot be read", async (file) => {
    const path = file === "canonical" ? v2Path : statePath;
    const original = Buffer.from("{");
    mkdirSync(dirname(v2Path), { recursive: true });
    if (file === "legacy") writeFileSync(v2Path, JSON.stringify(DEFAULT_TOUR_STATE));
    writeFileSync(path, original);
    const candidate = `${path}.corrupt-${Math.trunc(lstatSync(path).mtimeMs)}`;
    writeFileSync(candidate, "");
    truncateSync(candidate, AVE_HOME_INPUT_MAX_BYTES + 1);

    expect(await invoke(channels.getState)).toMatchObject({ ok: true });
    expect(await invoke(channels.dismiss, { scenarioId: "welcome-v1" })).toMatchObject({ ok: true });
    expect(lstatSync(candidate).size).toBe(AVE_HOME_INPUT_MAX_BYTES + 1);
    expect(readFileSync(`${candidate}-1`)).toEqual(original);
    expect(legacyReaderHasSeenWelcome()).toBe(true);
    expect(storeWarn).not.toHaveBeenCalledWith("Unable to preserve damaged tour state");
  });

  it.each([
    { schemaVersion: 2, scenarios: [] },
    { schemaVersion: 2, scenarios: { "welcome-v1": null } },
    { schemaVersion: 2, scenarios: { "welcome-v1": { completedAt: "invalid" } } },
  ])("suppresses Welcome for malformed canonical eligibility fields: %j", async (record) => {
    const bytes = Buffer.from(JSON.stringify(record));
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, bytes);
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { ...freshDecision, autoWelcome: false, releaseProposals: true },
    });
    expect(readFileSync(v2Path)).toEqual(bytes);
    expectCorruptBackup(v2Path, bytes);
  });

  it("keeps readable evidence from damaged canonical state", async () => {
    const seenAt = "2026-01-01T00:00:00.000Z";
    const record = { schemaVersion: 2, scenarios: { "welcome-v1": { seenAt, dismissedAt: null } }, guideHidden: true };
    const bytes = Buffer.from(JSON.stringify(record));
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, bytes);
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true,
      state: { guideHidden: true, scenarios: { "welcome-v1": { seenAt } } },
      decision: { ...freshDecision, autoWelcome: false, releaseProposals: true },
    });
    expect(readFileSync(v2Path)).toEqual(bytes);
    expectCorruptBackup(v2Path, bytes);
  });

  it("offers Welcome for a valid partial canonical file", async () => {
    const partial = JSON.stringify({ schemaVersion: 2, guideHidden: true });
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, partial);
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, state: { guideHidden: true }, decision: freshDecision,
    });
    expect(readFileSync(v2Path, "utf8")).toBe(partial);
    expect(readdirSync(dirname(v2Path)).some((name) => name.includes(".corrupt-"))).toBe(false);
  });

  it("recognizes a configured provider when another key check rejects", async () => {
    hasStoredSecret.mockImplementation(async (key) => {
      if (key === llmVendorSecretKey("claude")) return true;
      throw new Error("Key unavailable");
    });
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { ...freshDecision, returning: true, autoWelcome: false, releaseProposals: true },
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("suppresses Welcome when every key check rejects", async () => {
    hasStoredSecret.mockRejectedValue(new Error("Keys unavailable"));
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { ...freshDecision, autoWelcome: false, releaseProposals: true },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Unable to check provider setup; automatic Welcome skipped");
  });

  it("suppresses Welcome when a key check rejects and the other keys are absent", async () => {
    hasStoredSecret.mockImplementation(async (key) => {
      if (key === llmVendorSecretKey("claude")) throw new Error("Key unavailable");
      return false;
    });
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { ...freshDecision, autoWelcome: false, releaseProposals: true },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Unable to check provider setup; automatic Welcome skipped");
  });

  it.each(["stored API key", "selected subscription"])("releases proposals for a %s without history", async (provider) => {
    if (provider === "stored API key") {
      hasStoredSecret.mockImplementation(async (key) => key === llmVendorSecretKey("claude"));
    } else {
      activeChatRuntime = { kind: "subscription", provider: "codex-plan" };
    }
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
    });
    expect(existsSync(v2Path)).toBe(false);
  });

  it("returns the default for a missing file", async () => {
    expect(await invoke(channels.getState)).toEqual({ ok: true, state: DEFAULT_TOUR_STATE, decision: freshDecision });
    expect(existsSync(statePath)).toBe(false);
  });

  it("leaves an abandoned reservation unseen and lets the next visible card acknowledge it", async () => {
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: true, state: DEFAULT_TOUR_STATE });
    expect(existsSync(v2Path)).toBe(false);
    await invoke(channels.releaseApprovalHelp, FIRST_CLAIM_TOKEN);
    expect(await invokeFrom(secondWin, channels.claimApprovalHelp, NEXT_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: true });
    expect(existsSync(v2Path)).toBe(false);
    expect(await invokeFrom(secondWin, channels.ackApprovalHelp, NEXT_CLAIM_TOKEN)).toMatchObject({
      ok: true, state: { scenarios: { "approval-card-v1": { seenAt: expect.any(String) } } },
    });
    expect(JSON.parse(readFileSync(v2Path, "utf8")).scenarios["approval-card-v1"].seenAt).toEqual(expect.any(String));
  });

  it("serializes reservations across windows and binds acknowledgement and release to the owner and token", async () => {
    const [first, second] = await Promise.all([
      invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN),
      invokeFrom(secondWin, channels.claimApprovalHelp, NEXT_CLAIM_TOKEN),
    ]);
    expect(first).toEqual({ ok: true, claimed: true, state: DEFAULT_TOUR_STATE });
    expect(second).toEqual({ ok: true, claimed: false, state: DEFAULT_TOUR_STATE });

    await invokeFrom(secondWin, channels.releaseApprovalHelp, FIRST_CLAIM_TOKEN);
    expect(await invoke(channels.ackApprovalHelp, NEXT_CLAIM_TOKEN)).toMatchObject({ ok: true, acknowledged: false });
    expect(await invokeFrom(secondWin, channels.ackApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, acknowledged: false });
    expect(await invokeFrom(secondWin, channels.claimApprovalHelp, NEXT_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: false });
    expect(existsSync(v2Path)).toBe(false);
    expect(await invoke(channels.ackApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, acknowledged: true });
    expect(await invokeFrom(secondWin, channels.claimApprovalHelp, NEXT_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: false });
  });

  it("makes a departed window's reservation available to the next window", async () => {
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: true });
    win.webContents.mainFrame.detached = true;
    expect(await invokeFrom(secondWin, channels.claimApprovalHelp, NEXT_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: true });
  });

  it.each([channels.claimApprovalHelp, channels.ackApprovalHelp, channels.releaseApprovalHelp])(
    "rejects malformed tokens and extra arguments on %s", async (channel) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler for ${channel}`);
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      for (const args of [[], [null], [42], [""], ["x".repeat(4096)], [{ token: FIRST_CLAIM_TOKEN }], [FIRST_CLAIM_TOKEN, undefined]]) {
        await expect(handler(event, ...args)).resolves.toMatchObject({ ok: false, error: "invalid-token" });
      }
      expect(existsSync(v2Path)).toBe(false);
    },
  );

  it.each([
    { scenarios: { "approval-card-v1": null } },
    { scenarios: { "approval-card-v1": { seenAt: "invalid" } } },
    { scenarios: { "approval-card-v1": { dismissedAt: false } } },
    { tipsEnabled: "false" },
  ])("refuses a claim with damaged eligibility fields %j", async (fields) => {
    mkdirSync(dirname(v2Path), { recursive: true });
    const bytes = Buffer.from(JSON.stringify({ ...DEFAULT_TOUR_STATE, ...fields }));
    writeFileSync(v2Path, bytes);
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: false });
    expect(readFileSync(v2Path)).toEqual(bytes);
    expectCorruptBackup(v2Path, bytes);
  });

  it.each(["{", '{"schemaVersion":99}'])("refuses a damaged legacy-only eligibility file %s", async (contents) => {
    mkdirSync(dirname(statePath), { recursive: true });
    const bytes = Buffer.from(contents);
    writeFileSync(statePath, bytes);
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: false });
    expect(existsSync(v2Path)).toBe(false);
    expect(readFileSync(statePath)).toEqual(bytes);
    expectCorruptBackup(statePath, bytes);
  });

  it("rechecks tips before acknowledging a visible lesson", async () => {
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: true });
    mkdirSync(dirname(v2Path), { recursive: true });
    const disabled = { ...DEFAULT_TOUR_STATE, tipsEnabled: false };
    writeFileSync(v2Path, JSON.stringify(disabled));
    expect(await invoke(channels.ackApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, acknowledged: false });
    expect(JSON.parse(readFileSync(v2Path, "utf8"))).toEqual(disabled);
  });

  it("reports an acknowledgement write failure without persisting seen state", async () => {
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: true, claimed: true });
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("Storage is unavailable"));
    expect(await invoke(channels.ackApprovalHelp, FIRST_CLAIM_TOKEN)).toMatchObject({ ok: false, error: "write-failed" });
    expect(existsSync(v2Path)).toBe(false);
  });

  it("checks current tips and seen state before making a claim", async () => {
    await invoke(channels.getState);
    mkdirSync(dirname(v2Path), { recursive: true });
    const disabled = { ...DEFAULT_TOUR_STATE, tipsEnabled: false };
    writeFileSync(v2Path, JSON.stringify(disabled));
    expect(await invoke(channels.claimApprovalHelp, FIRST_CLAIM_TOKEN)).toEqual({ ok: true, claimed: false, state: disabled });
    const seen = { ...DEFAULT_TOUR_STATE, scenarios: { "approval-card-v1": { seenAt: "2026-01-01T00:00:00.000Z" } } };
    writeFileSync(v2Path, JSON.stringify(seen));
    expect(await invokeFrom(secondWin, channels.claimApprovalHelp, NEXT_CLAIM_TOKEN)).toEqual({ ok: true, claimed: false, state: seen });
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
    expect(await invoke(channels.getState)).toEqual({
      ...complete as object,
      decision: { welcomeOutcome: "completed", returning: true, autoWelcome: false, releaseProposals: true },
    });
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
      decision: freshDecision,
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

  it.each(["terminal-tab-v1", "approval-card-v1"])(
    "reserves a single launch slot across two windows for Terminal and %s", async (otherScenario) => {
      const results = await Promise.all([
        invokeFrom(win, channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }),
        invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: otherScenario }),
      ]);
      expect(results.filter((value) => (value as { granted?: boolean }).granted)).toHaveLength(1);
      expect(results).toContainEqual({ ok: true, granted: false, reason: "budget-reserved" });
      expect(existsSync(v2Path)).toBe(false);
    },
  );

  it("releases a reservation before first paint and binds acknowledgement to the next owner", async () => {
    const claim = await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" });
    expect(claim).toMatchObject({ ok: true, granted: true, token: expect.any(String) });
    const { token } = claim as { token: string };
    expect(await invokeFrom(secondWin, channels.release, { token })).toMatchObject({ ok: false });
    expect(await invokeFrom(secondWin, channels.ackShown, { token })).toMatchObject({ ok: false });
    expect(await invoke(channels.release, { token })).toEqual({ ok: true });
    expect(secondWin.webContents.send).toHaveBeenCalledWith(channels.autoTipAvailable, undefined);
    expect(existsSync(v2Path)).toBe(false);
    const retried = await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "approval-card-v1" });
    expect(retried).toMatchObject({ ok: true, granted: true, token: expect.any(String) });
    const nextToken = (retried as { token: string }).token;
    expect(nextToken).not.toBe(token);
    expect(await invoke(channels.ackShown, { token })).toMatchObject({ ok: false });
    expect(await invokeFrom(secondWin, channels.ackShown, { token: nextToken })).toMatchObject({
      ok: true, state: { scenarios: { "approval-card-v1": { seenAt: expect.any(String) } } },
    });
    expect(await invokeFrom(secondWin, channels.release, { token: nextToken })).toMatchObject({ ok: false });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ granted: false, reason: "budget-spent" });
  });

  it("frees a reservation when its unacknowledged owner closes", async () => {
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ granted: true });
    win.webContents.emit("destroyed");
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "memory-v1" })).toMatchObject({ granted: true });
  });

  it("keeps the reservation across same-document and subframe navigation, then frees it on reload", async () => {
    const claim = await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }) as { token: string };
    win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    win.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "memory-v1" }))
      .toMatchObject({ granted: false, reason: "budget-reserved" });
    win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(secondWin.webContents.send).toHaveBeenCalledExactlyOnceWith(channels.autoTipAvailable, undefined);
    expect(await invoke(channels.ackShown, { token: claim.token })).toMatchObject({ ok: false });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ granted: true });
  });

  it.each(["reload", "crash"])("cancels a claim when the owner has a %s during the eligibility read", async (event) => {
    const pending = invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" });
    if (event === "reload") win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    else win.webContents.emit("render-process-gone");
    expect(await pending).toMatchObject({ ok: false, error: "unauthorized-frame" });
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "memory-v1" })).toMatchObject({ granted: true });
  });

  it.each([false, true])("handles a crash after grant with acknowledgement=%s", async (acknowledged) => {
    const claim = await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }) as { token: string };
    if (acknowledged) expect(await invoke(channels.ackShown, { token: claim.token })).toMatchObject({ ok: true });
    win.webContents.emit("render-process-gone");
    expect(secondWin.webContents.send).toHaveBeenCalledTimes(acknowledged ? 0 : 1);
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "memory-v1" })).toMatchObject(
      acknowledged ? { granted: false, reason: "budget-spent" } : { granted: true },
    );
  });

  it.each([
    ["malformed JSON", "{"],
    ["an invalid inline tips preference", JSON.stringify({ ...DEFAULT_TOUR_STATE, tipsEnabled: "false" })],
  ])("refuses automatic education when legacy-only state contains %s", async (_label, raw) => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, raw);
    readFeatures.mockReturnValue({ onboardingCompleted: true });
    for (const window of [win, secondWin]) {
      expect(await invokeFrom(window, channels.getState)).toMatchObject({ ok: true, state: { tipsEnabled: false } });
      expect(await invokeFrom(window, channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }))
        .toMatchObject({ ok: false, error: "read-failed" });
    }
    expect(await invoke(channels.markSeen, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: false, error: "write-failed" });
    expect(existsSync(v2Path)).toBe(false);
    expect(readFileSync(statePath, "utf8")).toBe(raw);
    expectCorruptBackup(statePath, Buffer.from(raw));
  });

  it("refuses automatic education when the legacy-only path cannot be read", async () => {
    mkdirSync(statePath, { recursive: true });
    expect(await invoke(channels.getState)).toMatchObject({ ok: true, state: { tipsEnabled: false } });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: false, error: "read-failed" });
    expect(existsSync(v2Path)).toBe(false);
  });

  it("fails closed on unreadable canonical state without spending the slot", async () => {
    mkdirSync(v2Path, { recursive: true });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: false, error: "read-failed" });
    rmdirSync(v2Path);
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: true, granted: true });
  });

  it("refuses a malformed canonical tips preference", async () => {
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, JSON.stringify({ ...DEFAULT_TOUR_STATE, tipsEnabled: "false" }));
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: false, error: "read-failed" });
  });

  it("keeps the launch spent if the first-paint history write fails", async () => {
    const claim = await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" });
    expect(claim).toMatchObject({ granted: true });
    mkdirSync(v2Path, { recursive: true });
    expect(await invoke(channels.ackShown, { token: (claim as { token: string }).token })).toMatchObject({ ok: false, error: "write-failed" });
    rmdirSync(v2Path);
    win.webContents.emit("destroyed");
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "browser-tab-v1" })).toMatchObject({
      granted: false, reason: "budget-spent",
    });
  });

  it("broadcasts the saved tips preference to both app windows", async () => {
    expect(await invoke(channels.setTipsEnabled, { enabled: false })).toMatchObject({ ok: true });
    for (const window of [win, secondWin]) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channels.tipsEnabledChanged, { enabled: false });
    }
  });

  it("refuses a claim for a lesson already shown or while tips are off, without spending the budget", async () => {
    await invoke(channels.markSeen, { scenarioId: "terminal-tab-v1" });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "terminal-tab-v1" })).toEqual({ ok: true, granted: false, reason: "already-seen" });
    expect(await invoke(channels.setTipsEnabled, { enabled: false })).toMatchObject({ ok: true, state: { tipsEnabled: false } });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "browser-tab-v1" })).toEqual({ ok: true, granted: false, reason: "tips-disabled" });
    expect(await invoke(channels.setTipsEnabled, { enabled: true })).toMatchObject({ ok: true, state: { tipsEnabled: true } });
    expect(await invoke(channels.claimAutoTip, { scenarioId: "browser-tab-v1" })).toMatchObject({ ok: true, granted: true, token: expect.any(String) });
  });

  it("keeps an explicit showing seen across windows for this launch if the history write fails", async () => {
    mkdirSync(v2Path, { recursive: true });
    expect(await invoke(channels.markSeen, { scenarioId: "terminal-tab-v1" })).toMatchObject({ ok: false, error: "write-failed" });
    rmdirSync(v2Path);
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }))
      .toMatchObject({ granted: false, reason: "already-seen" });
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "memory-v1" }))
      .toMatchObject({ granted: true });
  });

  it("writes release history explicitly and broadcasts it to both windows without spending the slot", async () => {
    const scenarioId = "release-0.16.0";
    expect(await invoke(channels.claimAutoTip, { scenarioId })).toMatchObject({ ok: false, error: "invalid-scenario-id" });
    const saved = await invoke(channels.markSeen, { scenarioId }) as TourStateResult;
    expect(saved).toMatchObject({
      ok: true, state: { scenarios: { [scenarioId]: { seenAt: expect.any(String) } } },
    });
    for (const window of [win, secondWin]) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channels.releaseSeen, { scenarioId });
    }
    expect(await invokeFrom(secondWin, channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }))
      .toMatchObject({ ok: true, granted: true });
    vi.resetModules();
    const { readTourState } = await import("../../../main/tour-state-store.js");
    expect(await readTourState(() => false)).toMatchObject({ state: saved.ok && saved.state });
  });

  it("rejects unknown release IDs and broadcasts only saved release history", async () => {
    for (const scenarioId of ["release-0.15.0", "release-0.17.0", "release-"]) {
      expect(await invoke(channels.markSeen, { scenarioId })).toMatchObject({ ok: false, error: "invalid-scenario-id" });
    }
    mkdirSync(v2Path, { recursive: true });
    expect(await invoke(channels.markSeen, { scenarioId: "release-0.16.0" })).toMatchObject({ ok: false, error: "write-failed" });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(secondWin.webContents.send).not.toHaveBeenCalled();
  });

  it("never lets Welcome or a plugin proposal key spend the automatic budget", async () => {
    for (const scenarioId of ["welcome-v1", "proposal:acme.plugin:setup", "acme.plugin:setup"]) {
      expect(await invoke(channels.claimAutoTip, { scenarioId })).toMatchObject({ ok: false, error: "invalid-scenario-id" });
    }
    expect(await invoke(channels.claimAutoTip, { scenarioId: "work-board-v1" })).toMatchObject({ ok: true, granted: true, token: expect.any(String) });
  });

  it.each(["release-0.16.0", "approval-card-v1"])("rejects an explicit start for %s", async (scenarioId) => {
    expect(await invoke(channels.start, { scenarioId })).toMatchObject({ ok: false, error: "invalid-scenario-id" });
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(secondWin.webContents.send).not.toHaveBeenCalled();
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
    [channels.claimApprovalHelp, FIRST_CLAIM_TOKEN],
    [channels.ackApprovalHelp, FIRST_CLAIM_TOKEN],
    [channels.releaseApprovalHelp, FIRST_CLAIM_TOKEN],
    [channels.start, { scenarioId: "welcome-v1" }],
    [channels.markSeen, { scenarioId: "welcome-v1" }],
    [channels.markComplete, { scenarioId: "welcome-v1" }],
    [channels.dismiss, { scenarioId: "welcome-v1" }],
    [channels.completeMilestone, { milestoneId: "first-reply" }],
    [channels.setGuideHidden, { hidden: true }],
    [channels.setTipsEnabled, { enabled: false }],
    [channels.claimAutoTip, { scenarioId: "terminal-tab-v1" }],
    [channels.ackShown, { token: "foreign-token" }],
    [channels.release, { token: "foreign-token" }],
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
    [channels.setTipsEnabled, { enabled: "false" }, "invalid-tips-enabled"],
    [channels.claimAutoTip, { scenarioId: "unknown-tour" }, "invalid-scenario-id"],
    [channels.ackShown, { token: true }, "invalid-auto-tip-token"],
    [channels.release, {}, "invalid-auto-tip-token"],
  ])("rejects an invalid payload on %s before writing", async (channel, payload, error) => {
    expect(await invoke(channel, payload)).toMatchObject({ ok: false, error, message: expect.any(String) });
    expect(readFeatures).not.toHaveBeenCalled();
    expect(existsSync(statePath)).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it("reports a read failure and retries legacy settings import once", async () => {
    mkdirSync(v2Path, { recursive: true });
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { ...freshDecision, autoWelcome: false, releaseProposals: true },
    });
    expect(readFeatures).toHaveBeenCalledExactlyOnceWith("features");
    readFeatures.mockReturnValue({ onboardingCompleted: true });
    rmdirSync(v2Path);
    const imported = await invoke(channels.getState);
    expect(imported).toEqual({
      ok: true,
      decision: { welcomeOutcome: "completed", returning: true, autoWelcome: false, releaseProposals: true },
      state: {
        ...DEFAULT_TOUR_STATE,
        scenarios: { "welcome-v1": { seenAt: expect.any(String), completedAt: expect.any(String) } },
      },
    });
    expect(await invoke(channels.getState)).toEqual(imported);
    expect(readFeatures.mock.calls).toEqual([["features"], ["features"], ["features"]]);
  });

  it("returns the decision from readable evidence when migration cannot write", async () => {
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
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { welcomeOutcome: "completed", returning: true, releaseProposals: true },
    });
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
      expect(await invoke(channels.getState)).toMatchObject({
        ok: true, decision: { welcomeOutcome: channel === channels.dismiss ? "dismissed" : "completed", releaseProposals: true },
      });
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
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { welcomeOutcome: "completed", releaseProposals: true },
    });
    expect(legacyReaderHasSeenWelcome()).toBe(true);
  });

  it("mirrors a salvaged completion while preserving damaged canonical bytes", async () => {
    const completedAt = "2026-01-01T00:00:00.000Z";
    const bytes = Buffer.from(JSON.stringify({
      ...DEFAULT_TOUR_STATE,
      scenarios: { "welcome-v1": { completedAt, dismissedAt: "invalid" } },
    }));
    mkdirSync(dirname(v2Path), { recursive: true });
    writeFileSync(v2Path, bytes);
    expect(legacyReaderHasSeenWelcome()).toBe(false);

    expect(await invoke(channels.getState)).toMatchObject({
      ok: true,
      state: { scenarios: { "welcome-v1": { completedAt } } },
      decision: { welcomeOutcome: "completed", autoWelcome: false, releaseProposals: true },
    });
    expect(legacyReaderHasSeenWelcome()).toBe(true);
    expect(readFileSync(v2Path)).toEqual(bytes);
    expectCorruptBackup(v2Path, bytes);
  });

  const sessionFile = "11111111-1111-4111-8111-111111111111.jsonl";
  it.each([
    ["main", `sessions/${sessionFile}`],
    ["routine", `sessions/${sessionFile}`],
    ["side-chat", `side-chat/sessions/${sessionFile}`],
    ["subagent and work-board conversations", `subagent/sessions/${sessionFile}`],
    ["work-board run transcript", `work-board/sessions/1/${sessionFile}`],
  ])("recognizes %s history without recording a Welcome outcome", async (_family, relativePath) => {
    const transcript = join(tempDir, relativePath);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "Unreadable as a transcript", { mode: 0o000 });
    expect(await invoke(channels.getState)).toEqual({
      ok: true, state: DEFAULT_TOUR_STATE,
      decision: { welcomeOutcome: null, returning: true, autoWelcome: false, releaseProposals: true },
    });
    expect(existsSync(v2Path)).toBe(false);
    expect(existsSync(statePath)).toBe(false);
  });

  it("reports unknown history when a session directory cannot be opened", async () => {
    writeFileSync(join(tempDir, "sessions"), "Not a directory");
    const decision = { ...freshDecision, autoWelcome: false, releaseProposals: true };
    expect(await invoke(channels.getState)).toMatchObject({ ok: true, decision });
    expect(await invokeFrom(secondWin, channels.getState)).toMatchObject({ ok: true, decision });
    expect(warn).toHaveBeenCalledExactlyOnceWith("Unable to check prior conversation usage; automatic Welcome skipped");
    expect(existsSync(v2Path)).toBe(false);
  });

  it("uses directory entries for a large archive without loading transcripts", async () => {
    const sessions = join(tempDir, "sessions");
    mkdirSync(sessions);
    for (let index = 0; index < 512; index += 1) {
      writeFileSync(join(sessions, `11111111-1111-4111-8111-${String(index).padStart(12, "0")}.jsonl`), "{");
    }
    const directoryProbe = vi.spyOn(fs, "opendir");
    const readFile = vi.spyOn(fs, "readFile");
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { returning: true, releaseProposals: true },
    });
    expect(directoryProbe).toHaveBeenCalledExactlyOnceWith(sessions);
    expect(readFile.mock.calls.some(([path]) => String(path).endsWith(".jsonl"))).toBe(false);
    expect(existsSync(v2Path)).toBe(false);
  });

  it("recovers a completion previously inferred and committed to the mirror", async () => {
    const completedAt = "2026-01-01T00:00:00.000Z";
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      completedScenarios: ["first-boot-essentials"], inferredCompletedAt: completedAt,
    }));
    const directoryProbe = vi.spyOn(fs, "opendir");
    expect(await invoke(channels.getState)).toMatchObject({
      ok: true, decision: { welcomeOutcome: "completed", returning: true, releaseProposals: true },
      state: { scenarios: { "welcome-v1": { completedAt, source: "inferred" } } },
    });
    expect(directoryProbe).not.toHaveBeenCalled();
    expect(existsSync(v2Path)).toBe(true);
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
