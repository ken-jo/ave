import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { _resetAveHomePrivacyForTest, ensureAveHomePrivate } from "../../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../../shared/ave-home-configuration.js";
import { useTempPaths as registerTempPaths } from "../../../__tests__/test-helpers.js";
import { SystemPromptBuilder } from "../../../prompts/system-prompt-builder.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { MemoryManager } from "../../../memory/memory-manager.js";
import { _resetAveHomeTrustForTest, AVE_HOME_INPUT_MAX_BYTES, evaluateAveHomeTrustAtBoot, readAveHomeInputSync, writeAveHomeInputFileSync } from "../../../shared/ave-home-trust.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootContext } from "../../context.js";
import { createBootHostFixture } from "../../../__tests__/support/host-runtime.js";

registerConfigurationOwner();
const homeFixture = registerTempPaths("ave-boot-agents-", ".ave");

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  fire: vi.fn(),
  notificationOptions: vi.fn(),
  readPartitions: vi.fn(async (): Promise<string[] | null> => null),
  wirePersistence: vi.fn(),
  seedPartitions: vi.fn(),
}));

vi.mock("../../../main/notification-service.js", () => ({
  NotificationService: class {
    constructor(options: unknown) { h.notificationOptions(options); }
    deliver = h.fire;
    fire = h.fire;
  },
}));

vi.mock("../../../main/plugin-auth-partition-store.js", () => ({
  readPersistedPluginAuthPartitions: h.readPartitions,
  writePersistedPluginAuthPartitions: vi.fn(async () => undefined),
  deletePersistedPluginAuthPartitions: vi.fn(async () => undefined),
  cleanupStaleTmpFiles: vi.fn(async () => undefined),
}));

vi.mock("../../../main/plugin-auth-partition-tracker.js", () => ({
  wirePluginAuthPartitionPersistence: h.wirePersistence,
  seedPluginAuthPartitions: h.seedPartitions,
}));

import { getLocale, setLocale, t } from "../../../i18n/index.js";
import { seedAveHomeDocs } from "../../../main/seed-ave-home-docs.js";
vi.mock("../../../lib/logger.js", () => ({
  createLogger: vi.fn(() => ({ warn: h.warn, info: vi.fn() })),
}));

import { setupNotifications } from "../notifications.js";
import { notifyHomeTrustPending } from "../home-privacy-notice.js";
import { createDesktopHostFixture } from "../../../__tests__/support/host-runtime.js";

function makeContext(host = createBootHostFixture()): BootContext {
  return {
    host,
    getMainWindow: () => null,
    aveHomeDocUpgradeMarkers: [],
    settingsService: {
      get: vi.fn(() => ({})),
    },
  } as unknown as BootContext;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  h.readPartitions.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("setupNotifications OS notification presenter", () => {
  it("does not repeat native identity registration during service setup", async () => {
    const initializeNotificationPresenter = vi.fn(() => true);
    const desktop = createDesktopHostFixture({ initializeNotificationPresenter });
    const ctx = makeContext(createBootHostFixture({ desktop }));

    await setupNotifications(ctx);

    expect(initializeNotificationPresenter).not.toHaveBeenCalled();
  });

  it("boots a host without a desktop surface", async () => {
    const ctx = makeContext();

    await setupNotifications(ctx);

    expect(ctx.host.desktop).toBeUndefined();
    expect(ctx.notificationService).toBeDefined();
  });
});

it("keeps live notification preferences authoritative over desktop options", async () => {
  const desktop = createDesktopHostFixture({
    notificationOptions: { isOsNotificationsEnabled: () => true },
  });
  const ctx = makeContext(createBootHostFixture({ desktop }));
  await setupNotifications(ctx);
  const options = h.notificationOptions.mock.calls[0][0] as {
    isOsNotificationsEnabled: () => boolean;
  };
  let enabled = false;
  vi.mocked(ctx.settingsService.get).mockImplementation(((key: string) => key === "alerts"
    ? { osNotificationsEnabled: enabled }
    : {}) as never);
  expect(options.isOsNotificationsEnabled()).toBe(false);
  enabled = true;
  expect(options.isOsNotificationsEnabled()).toBe(true);
});

it("fails closed on corrupt live partition state and emits a warning", async () => {
  const failure = new Error("corrupt partition state");
  h.readPartitions.mockRejectedValue(failure);

  await expect(setupNotifications(makeContext())).rejects.toBe(failure);
  expect(h.warn).toHaveBeenCalledWith(
    { event: "plugin_auth_partition_load_failed", sessionId: "boot" },
    "plugin_auth_partition_load_failed",
  );
  expect(h.wirePersistence).not.toHaveBeenCalled();
});

it.each(["skills", "prompts"])("notifies once when an offer is pending in %s", async (directory) => {
  const ctx = makeContext();
  ctx.aveHomeDocUpgradeMarkers = [{
    markerPath: [directory, "report.md.new"].join("/"),
    sourcePath: [directory, "report.md"].join("/"),
  }];

  await setupNotifications(ctx);
  expect(h.fire).toHaveBeenCalledExactlyOnceWith({
    kind: "system",
    title: t("be_boot.upgradeNotificationTitle"),
    body: t("be_boot.upgradeNotificationBody", { markerSummary: `~/.ave/${directory}/report.md.new` }),
  });
});

const EN_AGENTS_NOTICE = "AGENTS.md changed outside Ave, so Ave did not update its block. Review the home change in Settings → Permissions.";

it.each([
  { first: "accepted", language: "en", body: EN_AGENTS_NOTICE, deliveries: [1, 1, 1] },
  { first: "accepted", language: "ko", body: "Ave 외부에서 AGENTS.md가 변경되어 Ave 관리 블록을 갱신하지 않았습니다. 설정 → 권한에서 홈 변경 사항을 검토하세요.", deliveries: [1, 1, 1] },
  { first: "headless", language: "en", body: EN_AGENTS_NOTICE, deliveries: [0, 1, 1] },
  { first: "rejected", language: "en", body: EN_AGENTS_NOTICE, deliveries: [1, 2, 2] },
] as const)("delivers the $language home review notice across boots when the first attempt is $first", async ({ first, language, body, deliveries }) => {
  const home = homeFixture();
  vi.stubEnv("AVE_HOME", home);
  const locale = getLocale();
  setLocale(language);
  try {
    setFixtureOwner(dirname(home));
    const privacy = ensureAveHomePrivate(home);
    if (privacy.enforcement === "none") throw new Error(`Fixture home privacy failed: ${privacy.category}: ${privacy.reason}`);
    migrateAveHomeConfiguration(home, privacy);
    const path = join(home, "AGENTS.md");
    writeFileSync(path, "External instructions\r\n");
    for (const [attempt, count] of deliveries.entries()) {
      _resetAveHomeTrustForTest();
      const verdict = evaluateAveHomeTrustAtBoot(home);
      expect(verdict.pending).toBe(true);
      await seedAveHomeDocs();
      const ctx = makeContext(attempt === 0 && first === "headless"
        ? createBootHostFixture()
        : createBootHostFixture({ desktop: createDesktopHostFixture() }));
      await setupNotifications(ctx);
      h.fire.mockReturnValue({ accepted: attempt > 0 || first !== "rejected" });
      notifyHomeTrustPending(verdict, ctx);
      expect(h.fire).toHaveBeenCalledTimes(count);
    }
    for (const call of h.fire.mock.calls) {
      expect(call).toEqual([{ kind: "system", title: "AGENTS.md", body, bypassFocusGate: true }]);
    }
    expect(readFileSync(path, "utf8")).toBe("External instructions\r\n");
  } finally {
    h.fire.mockReset();
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    setLocale(locale);
    vi.unstubAllEnvs();
  }
});

it("reports the seeder refusal at boot and loads trusted malformed instructions unchanged", async () => {
  const home = homeFixture();
  const path = join(home, "AGENTS.md");
  const text = "Before\n<!-- AVE:END MANAGED -->\nAfter";
  vi.stubEnv("AVE_HOME", home);
  const locale = getLocale();
  setLocale("en");
  try {
    setFixtureOwner(dirname(home));
    const privacy = ensureAveHomePrivate(home);
    if (privacy.enforcement === "none") throw new Error(`Fixture home privacy failed: ${privacy.category}: ${privacy.reason}`);
    migrateAveHomeConfiguration(home, privacy);
    expect(evaluateAveHomeTrustAtBoot(home, privacy.enforcement === "win32-dacl" ? privacy.staleScan : undefined).pending).toBe(false);
    writeAveHomeInputFileSync(path, text);
    expect(readAveHomeInputSync(path).status).toBe("trusted");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "invalid-markers" });

    const memoryManager = new MemoryManager({ aveDir: home });
    memoryManager.load();
    const ctx = makeContext();
    await setupNotifications(ctx);
    expect(h.warn).toHaveBeenCalledExactlyOnceWith(
      "Ave skipped the AGENTS.md refresh because the file has invalid or repeated markers. Fix the markers or remove the whole managed block.",
    );
    expect(h.fire).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(memoryManager.getAgentsMd()).toBe(text);
    expect(new SystemPromptBuilder({ memoryManager, toolRegistry: new ToolRegistry() }).build()).toContain(text);
  } finally {
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    setLocale(locale);
    vi.unstubAllEnvs();
  }
});

it("continues startup and reports an oversized home instruction file", async () => {
  const home = homeFixture();
  const path = join(home, "AGENTS.md");
  const original = Buffer.alloc(AVE_HOME_INPUT_MAX_BYTES + 1, 0x61);
  vi.stubEnv("AVE_HOME", home);
  const locale = getLocale();
  setLocale("en");
  try {
    setFixtureOwner(dirname(home));
    const privacy = ensureAveHomePrivate(home);
    if (privacy.enforcement === "none") throw new Error(`Fixture home privacy failed: ${privacy.category}: ${privacy.reason}`);
    migrateAveHomeConfiguration(home, privacy);
    writeFileSync(path, original);
    expect(evaluateAveHomeTrustAtBoot(home, privacy.enforcement === "win32-dacl" ? privacy.staleScan : undefined).pending).toBe(true);
    const seeded = await seedAveHomeDocs();
    const memory = new MemoryManager({ aveDir: home });
    memory.load();
    expect(memory.getAgentsMd()).toHaveLength(0);
    const ctx = makeContext();
    await setupNotifications(ctx);
    expect(ctx.notificationService).toBeDefined();
    expect(seeded.agentsRefreshStatus).toBe("too-large");
    expect(h.warn).toHaveBeenCalledExactlyOnceWith("Ave skipped the AGENTS.md refresh because the file is or would be larger than 16 MiB.");
    expect(readFileSync(path).equals(original)).toBe(true);
  } finally {
    _resetAveHomeTrustForTest();
    _resetAveHomePrivacyForTest();
    setLocale(locale);
    vi.unstubAllEnvs();
  }
});
