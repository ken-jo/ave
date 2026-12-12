import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootContext } from "../../context.js";
import { createBootHostFixture } from "../../../__tests__/support/host-runtime.js";

const h = vi.hoisted(() => ({
  warn: vi.fn(),
  fire: vi.fn(),
  agentsRefreshStatus: vi.fn<() => string | null>(() => null),
  notificationOptions: vi.fn(),
  readPartitions: vi.fn(async (): Promise<string[] | null> => null),
  wirePersistence: vi.fn(),
  seedPartitions: vi.fn(),
}));

vi.mock("../../../main/seed-ave-home-docs.js", () => ({ getAgentsRefreshStatus: h.agentsRefreshStatus }));

vi.mock("../../../main/notification-service.js", () => ({
  NotificationService: class {
    constructor(options: unknown) { h.notificationOptions(options); }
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

vi.mock("../../../i18n/index.js", () => ({ t: vi.fn((key: string) => key) }));
vi.mock("../../../lib/logger.js", () => ({
  createLogger: vi.fn(() => ({ warn: h.warn, info: vi.fn() })),
}));

import { setupNotifications } from "../notifications.js";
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
  h.agentsRefreshStatus.mockReturnValue(null);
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
    title: "be_boot.upgradeNotificationTitle",
    body: "be_boot.upgradeNotificationBody",
  });
});

it("records a localized marker refusal once at boot without sending a notification", async () => {
  h.agentsRefreshStatus.mockReturnValue("invalid-markers");
  await setupNotifications(makeContext());
  expect(h.warn).toHaveBeenCalledExactlyOnceWith("rolesTab.agentsInvalidMarkers");
  expect(h.fire).not.toHaveBeenCalled();
});
