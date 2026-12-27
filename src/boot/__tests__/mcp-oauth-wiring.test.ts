import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpOAuthDependencies } from "../../mcp/mcp-oauth.js";

const capture = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn(), args: [] as unknown[] }));
vi.mock("../../mcp/mcp-manager.js", () => ({
  McpManager: class {
    constructor(...args: unknown[]) { capture.args = args; }
    async connectAll(options?: { boot?: boolean }) { await capture.connect(options); }
    async disconnectAll() { await capture.disconnect(); }
    async handlePolicyWithdrawal() {}
    async savedWriteFolders() { return ["E:\\shared"]; }
  },
}));
vi.mock("../../mcp/mcp-governance.js", () => ({ McpGovernance: class { startPolicyRefresh() {} } }));
vi.mock("../../mcp/mcp-elicitation-resolver.js", () => ({ createElicitationResolverFactory: () => undefined }));
import { createMcpServerDisconnectedSink } from "../../mcp/mcp-server-disconnect-sink.js";

import { setupMcp } from "../steps/mcp-setup.js";
import type { BootContext } from "../context.js";
import { savedWriteFolders } from "../../permissions/saved-write-folders.js";

beforeEach(() => { capture.args = []; });

async function wiring(encrypted = true, register: (disconnect: () => Promise<void>) => void = vi.fn()) {
  const settings = {
    isSecretStorageEncrypted: vi.fn(() => encrypted),
    getSecret: vi.fn(() => "development-plaintext"),
    getEncryptedSecret: vi.fn(() => "encrypted-record"),
    setSecret: vi.fn(async () => {}),
    deleteSecret: vi.fn(async () => {}),
  };
  const windows: { isDestroyed(): boolean; webContents: { send(channel: string, payload: unknown): void } }[] = [];
  const serverDisconnected = createMcpServerDisconnectedSink({
    getAllWindows: () => windows,
    fromPartition: () => ({ clearStorageData: async () => {} }),
  });
  const hostFetch = vi.fn();
  const shellOpenExternal = vi.fn(async () => {});
  const openOAuthLogin = vi.fn(async (_url: string, _login: import("../../main/oauth-login.js").OAuthLoginOptions) => {});
  const context = {
    settingsService: settings, singleHopNetworkFetch: hostFetch,
    host: { desktop: { shellOpenExternal, openOAuthLogin, serverDisconnected } },
  } as unknown as BootContext;
  await setupMcp(context, register);
  return { windows, settings, hostFetch, shellOpenExternal, openOAuthLogin, oauth: capture.args[7] as McpOAuthDependencies };
}

describe("remote authorization boot boundaries", () => {
  it("registers shutdown before a server can start during bootstrap", async () => {
    const register = vi.fn<(disconnect: () => Promise<void>) => void>();
    capture.connect.mockImplementationOnce(async () => {
      await register.mock.calls[0]?.[0]();
    });
    await wiring(true, register);
    expect(capture.connect).toHaveBeenCalledWith({ boot: true });
    expect(capture.disconnect).toHaveBeenCalledOnce();
  });

  it("connects the saved write folders to the MCP manager", async () => {
    await wiring();
    await expect(savedWriteFolders()).resolves.toEqual(["E:\\shared"]);
  });

  it("resolves disconnect recipients through live app ownership", async () => {
    const { windows } = await wiring();
    const disconnect = capture.args[5] as (id: string) => void;
    const send = vi.fn();
    disconnect("first");
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    windows.push({ isDestroyed: () => false, webContents: { send } });
    disconnect("second");
    await Promise.resolve();
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), { serverId: "second" });
  });

  it("uses the host egress transport and rejects legacy plaintext secret reads", async () => {
    const { settings, hostFetch, oauth } = await wiring();
    expect(capture.args[2]).toBe(hostFetch);
    expect(oauth.secrets.getSecret("mcp.oauth.record")).toBe("encrypted-record");
    expect(settings.getEncryptedSecret).toHaveBeenCalledWith("mcp.oauth.record");
    expect(settings.getSecret).not.toHaveBeenCalled();
  });

  it("answers encrypted-storage availability from the settings store, the single source of truth", async () => {
    const { settings, oauth } = await wiring(false);
    expect(oauth.secrets.canStoreEncrypted()).toBe(false);
    expect(settings.isSecretStorageEncrypted).toHaveBeenCalled();
    expect((await wiring(true)).oauth.secrets.canStoreEncrypted()).toBe(true);
  });

  it("refuses credential writes when the settings store cannot encrypt", async () => {
    const { settings, oauth } = await wiring(false);
    await expect(oauth.secrets.setSecret("mcp.oauth.record", "throwaway-secret")).rejects.toThrow("MCP authorization requires encrypted storage");
    expect(settings.setSecret).not.toHaveBeenCalled();
  });

  it("stores credentials through the existing secret store and opens only the host browser surface", async () => {
    const { settings, shellOpenExternal, openOAuthLogin, oauth } = await wiring();
    await oauth.secrets.setSecret("mcp.oauth.record", "throwaway-secret");
    expect(settings.setSecret).toHaveBeenCalledWith("mcp.oauth.record", "throwaway-secret", { requireEncrypted: true });
    await oauth.secrets.deleteSecret("mcp.oauth.record");
    expect(settings.deleteSecret).toHaveBeenCalledWith("mcp.oauth.record");
    const login = { completion: Promise.resolve(), onCancel: vi.fn(), timeoutMs: 10_000 };
    await oauth.openAuthorizationUrl("https://auth.example.test/authorize", login);
    expect(openOAuthLogin).toHaveBeenCalledWith("https://auth.example.test/authorize", login);
    expect(shellOpenExternal).not.toHaveBeenCalled();
  });
});
