import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../contract/app-contract.js";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn(), sendSync: vi.fn() } }));
vi.mock("../browser-native-input.js", () => ({ installBrowserNativeInput: vi.fn() }));
import { buildInternalApiSurface } from "../internal-api-surface.js";

afterEach(() => {
  vi.unstubAllEnvs();
  invoke.mockReset();
});

it("keeps ordinary search arguments and forwards only the explicit edit intent", async () => {
  const api = buildInternalApiSurface();
  const options = { projectRoot: "C:\\project", projectName: "project" };
  await api.memoryListSessions();
  await api.memoryListSessions(options);
  await api.memorySearchSessions("ordinary");
  await api.memorySearchSessions("scoped", options);
  await api.memorySearchSessions("newer", options, "join");
  expect(invoke.mock.calls).toEqual([
    [CHANNELS.memory.sessionsList],
    [CHANNELS.memory.sessionsList, options],
    [CHANNELS.memory.sessionsSearch, "ordinary"],
    [CHANNELS.memory.sessionsSearch, "scoped", options],
    [CHANNELS.memory.sessionsSearch, "newer", options, "join"],
  ]);
});

describe("dev preload surface: IPC round-trip bench", () => {
  it("omits perfNoop outside the E2E runtime", () => {
    vi.stubEnv("AVE_E2E", "");
    const dev = buildInternalApiSurface().dev;
    expect(Object.keys(dev).sort()).toEqual(["getPreflightStatus", "setPreflightOverride"]);
    expect("perfNoop" in dev).toBe(false);
    expect("perfCoreNoop" in dev).toBe(false);
  });

  it("omits perfNoop when AVE_E2E is set without the test NODE_ENV", () => {
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "production");
    expect("perfNoop" in buildInternalApiSurface().dev).toBe(false);
    expect("perfCoreNoop" in buildInternalApiSurface().dev).toBe(false);
  });

  it.each(["perfNoop", "perfCoreNoop"] as const)("invokes %s with no arguments only in the E2E runtime", async (name) => {
    vi.stubEnv("AVE_E2E", "1");
    vi.stubEnv("NODE_ENV", "test");
    invoke.mockResolvedValueOnce({ ok: true });
    await expect(buildInternalApiSurface().dev[name]?.()).resolves.toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledWith(CHANNELS.dev[name]);
  });
});
