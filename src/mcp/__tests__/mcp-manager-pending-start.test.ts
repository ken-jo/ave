/** A stdio server that nothing confines waits in the pending list; a yes connects it again with its own consent. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { mkdtempSync } from "node:fs";

const mockConnect = vi.fn();
const mockDisconnect = vi.fn().mockResolvedValue(undefined);
const setPublicationTargets = vi.fn();
const getApproval = vi.fn();
const created = vi.hoisted(() => [] as unknown[]);
const probe = vi.hoisted(() => ({ now: "no-backend" as "no-backend" | "confined" }));

vi.mock("../mcp-client.js", () => ({
  McpClient: class {
    constructor(config: unknown) { created.push(config); }
    connect = mockConnect;
    disconnect = mockDisconnect;
    setPublicationTargets = setPublicationTargets;
    getState = () => ({ id: "files", status: "connected" as const, registeredTools: [] });
  },
  scrubSecrets: (s: string) => s,
}));
vi.mock("../mcp-governance.js", () => ({
  McpGovernance: class {
    validateServer = () => ({ valid: true as const });
    getApproval = getApproval;
    unregisterRuntimeApproval = vi.fn();
    registerRuntimeApproval = vi.fn();
  },
}));
vi.mock("../../permissions/os-sandbox.js", async (original) => ({ ...await original<typeof import("../../permissions/os-sandbox.js")>(), probeExtensionStart: () => probe.now }));

vi.mock("../../marketplace/app/mcp-installer.js", async (original) => {
  const actual = await original<typeof import("../../marketplace/app/mcp-installer.js")>();
  return { ...actual, verifyInstalledMcpFiles: vi.fn(actual.verifyInstalledMcpFiles) };
});

import { verifyInstalledMcpFiles } from "../../marketplace/app/mcp-installer.js";
import { McpManager } from "../mcp-manager.js";
import type { McpServerConfig } from "../types.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { answerEachStart } from "../../__tests__/support/approved-extension-start.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { userServerFingerprint } from "../user-server-trust.js";
import {
  __resetExtensionStartsForTest, ExtensionStartConsentRequiredError, listPendingExtensionStarts, mcpStdioStartKey,
  setExtensionStartAsker, settlePendingExtensionStarts, takeExtensionStartGrant,
} from "../../permissions/extension-start-consent.js";

const testDir = mkdtempSync(join(tmpdir(), "ave-mcp-pending-"));
const SERVER: McpServerConfig = { id: "files", transport: "http", url: "https://example.com/mcp" };

function saveServers(...servers: McpServerConfig[]) {
  return writeFile(join(testDir, "mcp-servers.json"), JSON.stringify({ servers }));
}

async function makeManager(getSecret: () => Promise<string | null> = async () => null) {
  const { McpGovernance } = await import("../mcp-governance.js");
  const { ToolRegistry } = await import("../../tools/registry.js");
  return new McpManager(
    new (McpGovernance as new () => InstanceType<typeof McpGovernance>)(),
    new (ToolRegistry as new () => InstanceType<typeof ToolRegistry>)(),
    unusedNetworkFetch,
    join(testDir, "mcp-servers.json"),
    undefined,
    vi.fn(),
    { getSecret, setSecret: async () => undefined, deleteSecret: async () => undefined },
  );
}

beforeEach(async () => {
  mockConnect.mockReset();
  mockDisconnect.mockClear();
  setPublicationTargets.mockClear();
  getApproval.mockReset().mockReturnValue({ status: "approved" });
  created.length = 0;
  probe.now = "no-backend";
  await mkdir(testDir, { recursive: true });
});
afterEach(() => __resetExtensionStartsForTest());
afterAll(async () => { await rm(testDir, { recursive: true, force: true }); });

it("gives only a start that the user asked for the longer limit", async () => {
  const config = { id: "files", transport: "stdio", command: "node", args: ["serve"] } as const satisfies McpServerConfig;
  const requested = () => mockConnect.mock.lastCall?.[1];
  await saveServers(config);
  const manager = await makeManager();

  await manager.connectAll();
  expect(requested()).toEqual({ requested: false });
  await manager.startServer("files");
  expect(requested()).toEqual({ requested: true });
  await manager.addConfig({ ...config, id: "added" }, { requested: true });
  expect(requested()).toEqual({ requested: true });
  await manager.addConfig({ ...config, id: "imported" });
  expect(requested()).toEqual({ requested: false });

  for (const now of ["no-backend", "confined"] as const) {
    probe.now = "no-backend";
    mockConnect.mockRejectedValueOnce(new ExtensionStartConsentRequiredError("no-backend"));
    await expect(manager.connectServer(config, { force: true })).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    setExtensionStartAsker({ ask: answerEachStart(() => "yes"), notify: vi.fn() });
    probe.now = now;
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(requested()).toEqual({ requested: now === "no-backend" });
  }
});

describe("an MCP server start that nothing confines", () => {
  it.each(["darwin", "linux"] as const)("keeps a concurrent connection when a forced stdio start resumes on %s", async (platform) => {
    const host = process.platform;
    const retryLookup = deferred<string>();
    const lookupStarted = deferred<void>();
    const config = { id: "files", transport: "stdio", command: "node", args: ["serve"] } as const satisfies McpServerConfig;
    const fingerprint = userServerFingerprint(config);
    await saveServers(config);
    const manager = await makeManager(() => {
      lookupStarted.resolve();
      return retryLookup.promise;
    });
    setProcessPlatform(platform);
    try {
      mockConnect.mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new ExtensionStartConsentRequiredError("no-backend"))
        .mockResolvedValue(undefined);
      await manager.connectServer(config);
      await expect(manager.connectServer(config, { force: true })).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);

      getApproval.mockReturnValueOnce(undefined);
      setExtensionStartAsker({ ask: answerEachStart(() => "yes"), notify: vi.fn() });
      const retry = settlePendingExtensionStarts({ sessionId: "s1", attended: true });
      try {
        await Promise.race([lookupStarted.promise, retry]);
        await manager.connectServer(config);
      } finally {
        retryLookup.resolve(fingerprint);
        await retry;
      }

      expect(mockConnect).toHaveBeenCalledTimes(3);
      expect(mockDisconnect.mock.contexts).not.toContain(mockConnect.mock.contexts[2]);
      expect(listPendingExtensionStarts()).toEqual([]);
    } finally {
      setProcessPlatform(host);
    }
  });

  it.runIf(process.platform === "win32").each(["approved", "confined"] as const)(
    "keeps the incumbent until a deferred stdio replacement becomes %s and publishes",
    async (outcome) => {
      const manager = await makeManager();
      const config = { id: "files", transport: "stdio", command: "node", args: ["serve"] } as const satisfies McpServerConfig;
      await saveServers(config);
      mockConnect.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ExtensionStartConsentRequiredError("no-backend"))
        .mockImplementationOnce(async () => {
          const grant = takeExtensionStartGrant(mcpStdioStartKey(config.id));
          expect(Boolean(grant)).toBe(outcome === "approved");
        });
      await manager.connectServer(config);
      const original = mockConnect.mock.contexts[0];
      await expect(manager.connectServer(config, { force: true })).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
      expect(mockDisconnect.mock.contexts).not.toContain(original);

      const ask = vi.fn(answerEachStart(() => "yes"));
      setExtensionStartAsker({ ask, notify: vi.fn() });
      if (outcome === "confined") probe.now = "confined";
      await settlePendingExtensionStarts({ sessionId: "s1", attended: true });

      expect(ask).toHaveBeenCalledTimes(outcome === "approved" ? 1 : 0);
      expect(mockConnect).toHaveBeenCalledTimes(3);
      expect(setPublicationTargets.mock.contexts.at(-1)).toBe(mockConnect.mock.contexts[2]);
      const retiredAt = mockDisconnect.mock.contexts.indexOf(original);
      expect(retiredAt).toBeGreaterThanOrEqual(0);
      const publishedAt = setPublicationTargets.mock.invocationCallOrder.at(-1);
      if (publishedAt === undefined) throw new Error("Expected MCP tool publication");
      expect(mockDisconnect.mock.invocationCallOrder[retiredAt]).toBeGreaterThan(publishedAt);
      expect(listPendingExtensionStarts()).toEqual([]);
    },
  );

  it.runIf(process.platform === "win32").each(["trusted host denied", "trusted host preflight failed"])(
    "keeps the incumbent and its tools when %s",
    async (reason) => {
      const manager = await makeManager();
      const config = { id: "files", transport: "stdio", command: "node", args: ["serve"] } as const satisfies McpServerConfig;
      mockConnect.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(reason));
      await manager.connectServer(config);
      const incumbent = mockConnect.mock.contexts[0];
      await expect(manager.connectServer(config, { force: true })).rejects.toThrow(reason);
      expect(mockDisconnect.mock.contexts).not.toContain(incumbent);
      expect(setPublicationTargets.mock.contexts).toEqual([incumbent]);
    },
  );

  it("is left unconnected in the pending list, and a yes connects it again", async () => {
    await saveServers(SERVER);
    const manager = await makeManager();
    mockConnect.mockRejectedValueOnce(new ExtensionStartConsentRequiredError("no-backend")).mockResolvedValue(undefined);
    await expect(manager.connectServer(SERVER)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    expect(listPendingExtensionStarts()).toMatchObject([{ key: "mcp-stdio:files", kind: "mcp-stdio", cause: "no-backend", state: "pending" }]);
    expect(mockConnect).toHaveBeenCalledTimes(1);

    const ask = vi.fn(answerEachStart(() => "yes"));
    setExtensionStartAsker({ ask, notify: vi.fn() });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(listPendingExtensionStarts()).toEqual([]);
  });

  it("stays unconnected after a no, with one notice", async () => {
    const manager = await makeManager();
    mockConnect.mockRejectedValue(new ExtensionStartConsentRequiredError("no-backend"));
    await expect(manager.connectServer(SERVER)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    const notify = vi.fn();
    setExtensionStartAsker({ ask: answerEachStart(() => "no"), notify });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("connects with no card once a backend confines the server", async () => {
    await saveServers(SERVER);
    const manager = await makeManager();
    mockConnect.mockRejectedValueOnce(new ExtensionStartConsentRequiredError("no-backend")).mockResolvedValue(undefined);
    await expect(manager.connectServer(SERVER)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    const ask = vi.fn(answerEachStart(() => "yes"));
    setExtensionStartAsker({ ask, notify: vi.fn() });
    probe.now = "confined";
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).not.toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(listPendingExtensionStarts()).toEqual([]);
  });

  it.each([
    ["command", { command: "bun" }],
    ["args", { args: ["serve", "--all"] }],
    ["env", { env: { MODE: "b" } }],
    ["cwd", { cwd: "/tmp/other" }],
  ])("asks again after a no once the server's %s is edited", async (_field, change) => {
    const manager = await makeManager();
    const stdio: McpServerConfig = { id: "files", transport: "stdio", command: "node", args: ["serve"], env: { MODE: "a" } };
    await saveServers(stdio);
    mockConnect.mockRejectedValue(new ExtensionStartConsentRequiredError("no-backend"));
    await expect(manager.connectServer(stdio)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    const ask = vi.fn(answerEachStart(() => "no"));
    setExtensionStartAsker({ ask, notify: vi.fn() });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(1);

    // The same config keeps the no.
    await expect(manager.connectServer({ ...stdio, args: ["serve"], env: { MODE: "a" } })).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(1);

    const edited = { ...stdio, ...change } as McpServerConfig;
    await saveServers(edited);
    await expect(manager.connectServer(edited)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each(["same", "other"])("rechecks a pending answer after a disk edit to the %s server", async target => {
    const manager = await makeManager();
    const server = { id: "files", transport: "stdio", command: "node" } as const;
    const file = manager.getConfigPath();
    try {
      await writeFile(file, JSON.stringify({ servers: [server] }));
      mockConnect.mockRejectedValueOnce(new ExtensionStartConsentRequiredError("no-backend"));
      await expect(manager.connectServer(server)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
      const changed = { ...server, sandboxEnabled: true };
      const servers = target === "same" ? [changed] : [server, { ...changed, id: "other" }];
      await writeFile(file, JSON.stringify({ servers }));
      setExtensionStartAsker({ ask: answerEachStart(() => "yes"), notify: vi.fn() });
      await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
      expect(mockConnect).toHaveBeenCalledTimes(target === "same" ? 1 : 2);
      expect(takeExtensionStartGrant(mcpStdioStartKey(server.id))).toBeUndefined();
    } finally {
      await rm(file, { force: true });
    }
  });

  it("does not spend a yes on a command edited while the approved start was on its way", async () => {
    const manager = await makeManager();
    const stdio: McpServerConfig = { id: "files", transport: "stdio", command: "node", args: ["serve"] };
    const edited: McpServerConfig = { ...stdio, command: "bun" };
    await saveServers(stdio);
    const refused = () => new ExtensionStartConsentRequiredError("no-backend");
    const left: unknown[] = [];
    let connects = 0;
    // The second connect is the approved retry; the edit reconnects before that client spawns.
    mockConnect.mockImplementation(async () => {
      connects += 1;
      if (connects === 2) {
        await expect(manager.connectServer(edited, { force: true })).rejects.toThrow("mcp-start-pending");
        left.push(takeExtensionStartGrant(mcpStdioStartKey("files")));
      }
      throw refused();
    });
    await expect(manager.connectServer(stdio)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    const ask = vi.fn(answerEachStart(() => "yes"));
    setExtensionStartAsker({ ask, notify: vi.fn() });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(left).toEqual([undefined]);
    expect(connects).toBe(2);
    expect(listPendingExtensionStarts()).toEqual([]);
    await saveServers(edited);
    await expect(manager.connectServer(edited, { force: true })).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    expect(listPendingExtensionStarts()).toMatchObject([{ key: mcpStdioStartKey("files"), state: "pending" }]);

    created.length = 0;
    mockConnect.mockResolvedValue(undefined);
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(created).toMatchObject([{ command: "bun" }]);
  });

  it("clears a yes given on a shared card when the server's config is edited before its turn to start", async () => {
    const manager = await makeManager();
    const first: McpServerConfig = { id: "first", transport: "stdio", command: "node", args: ["a"] };
    const files: McpServerConfig = { id: "files", transport: "stdio", command: "node", args: ["serve"] };
    const edited: McpServerConfig = { ...files, args: ["serve", "--all"] };
    await saveServers(first, files);
    const left: unknown[] = [];
    let connects = 0;
    mockConnect.mockImplementation(async () => {
      connects += 1;
      // The third connect is the first server's approved start. While it runs, the second server, also answered yes, is edited.
      if (connects === 3) {
        await saveServers(first, edited);
        left.push(listPendingExtensionStarts().map((entry) => entry.key));
        await manager.connectServer(edited, { force: true }).catch(() => {});
        left.push(takeExtensionStartGrant(mcpStdioStartKey("files")));
        return;
      }
      throw new ExtensionStartConsentRequiredError("no-backend");
    });
    await expect(manager.connectServer(first)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    await expect(manager.connectServer(files)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    const ask = vi.fn(answerEachStart(() => "yes"));
    setExtensionStartAsker({ ask, notify: vi.fn() });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0].map((start) => start.key)).toEqual(["mcp-stdio:first", "mcp-stdio:files"]);
    // Both were answered yes and left the list; the edit burned the second one's yes before anything could take it.
    expect(left).toEqual([[], undefined]);
    // The old config was never started on its yes: after the edit only the edited config was tried, and refused.
    expect(connects).toBe(4);
    expect(created.at(-1)).toMatchObject({ args: ["serve", "--all"] });
    expect(listPendingExtensionStarts()).toMatchObject([{ key: "mcp-stdio:files", state: "pending" }]);

    mockConnect.mockReset().mockResolvedValue(undefined);
    created.length = 0;
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[1]?.[0].map((start) => start.key)).toEqual(["mcp-stdio:files"]);
    expect(created).toMatchObject([{ args: ["serve", "--all"] }]);
  });

  it("never reconnects the old config of a server edited while it waited", async () => {
    const manager = await makeManager();
    const edited: McpServerConfig = { ...SERVER, url: "https://example.org/mcp" };
    await saveServers(edited);
    mockConnect.mockRejectedValue(new ExtensionStartConsentRequiredError("no-backend"));
    await expect(manager.connectServer(SERVER)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    await expect(manager.connectServer(edited)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    mockConnect.mockResolvedValue(undefined);
    created.length = 0;
    setExtensionStartAsker({ ask: answerEachStart(() => "yes"), notify: vi.fn() });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(created).toEqual([edited]);
    expect(listPendingExtensionStarts()).toEqual([]);
  });

  it("forgets the waiting start of a removed server", async () => {
    const manager = await makeManager();
    mockConnect.mockRejectedValue(new ExtensionStartConsentRequiredError("no-backend"));
    await expect(manager.connectServer(SERVER)).rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
    await manager.removeConfig(SERVER.id);
    expect(listPendingExtensionStarts()).toEqual([]);
    const ask = vi.fn(answerEachStart(() => "yes"));
    setExtensionStartAsker({ ask, notify: vi.fn() });
    await settlePendingExtensionStarts({ sessionId: "s1", attended: true });
    expect(ask).not.toHaveBeenCalled();
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it("does not queue any other connect failure", async () => {
    const manager = await makeManager();
    mockConnect.mockRejectedValue(new Error("connection refused"));
    await expect(manager.connectServer(SERVER)).rejects.toThrow("connection refused");
    expect(listPendingExtensionStarts()).toEqual([]);
  });

  it("shows no error on a connected row when an overlapping earlier start fails", async () => {
    const platform = process.platform;
    setProcessPlatform("win32");
    try {
      const manager = await makeManager();
      const [first, second] = [deferred<void>(), deferred<void>()];
      mockConnect.mockReturnValueOnce(first.promise.then(() => { throw new Error("no answer"); })).mockReturnValueOnce(second.promise);
      const slow = expect(manager.connectServer(SERVER)).rejects.toThrow("no answer");
      await vi.waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));
      const retry = manager.connectServer(SERVER);
      await vi.waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(2));
      first.resolve();
      await slow;
      expect(manager.listServers()).toEqual([{ id: "files", status: "error", registeredTools: [], lastError: "no answer" }]);
      second.resolve();
      await retry;
      expect(manager.listServers()).toEqual([{ id: "files", status: "connected", registeredTools: [] }]);
    } finally { setProcessPlatform(platform); }
  });

  it("keeps the reason when the installed files are refused before the server starts", async () => {
    const manager = await makeManager();
    const config = { id: "files", transport: "stdio", command: "node", args: ["serve"] } as const satisfies McpServerConfig;
    const refused = new Error("its files changed after install; reinstall it");
    vi.mocked(verifyInstalledMcpFiles).mockRejectedValueOnce(refused);
    await expect(manager.connectServer(config)).rejects.toBe(refused);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(manager.listServers()).toEqual([{ id: "files", status: "error", registeredTools: [], lastError: refused.message }]);
  });

  it("keeps the reason of a failed start on the server's row until the next start or stop", async () => {
    const manager = await makeManager();
    mockConnect.mockRejectedValueOnce(new Error("connection refused"));
    await expect(manager.connectServer(SERVER)).rejects.toThrow("connection refused");
    expect(manager.listServers()).toEqual([{ id: "files", status: "error", registeredTools: [], lastError: "connection refused" }]);

    mockConnect.mockResolvedValueOnce(undefined);
    await manager.connectServer(SERVER);
    expect(manager.listServers()).toEqual([{ id: "files", status: "connected", registeredTools: [] }]);

    mockConnect.mockRejectedValueOnce(new Error("connection refused"));
    await expect(manager.connectServer(SERVER, { force: true })).rejects.toThrow("connection refused");
    await manager.killSwitch("files");
    expect(manager.listServers()).toEqual([]);
  });
});
