import { readFileSync } from "node:fs";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mcpAppPartitionName, MCP_APP_PARTITION_PREFIX } from "../../shared/mcp-app-partition.js";
import {
  createMcpAppProxySession,
  _resetMcpAppProxySessions,
} from "../mcp-app-protocol.js";

const mockOnBeforeRequest = vi.fn();
const mockOnBeforeRequestMcp = vi.fn();
const mockOnBeforeRequestPlugin = vi.fn();
const mockRegisterPreloadScriptPlugin = vi.fn();
const mockProtocolHandlePlugin = vi.fn();
const mockRegisterPreloadScriptMcp = vi.fn();
const mockProtocolHandleMcp = vi.fn();
const setOwnProxy = vi.fn(async () => undefined);
const mockSession = {
  webRequest: {
    onBeforeRequest: mockOnBeforeRequest,
  },
  registerPreloadScript: vi.fn(),
  setPermissionRequestHandler: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
  setDevicePermissionHandler: vi.fn(),
  on: vi.fn(),
};
const mockMcpSession = {
  webRequest: {
    onBeforeRequest: mockOnBeforeRequestMcp,
  },
  // The MCP-app partition now also carries the sandbox-proxy relay preload and the `ave-mcp-app://` protocol handler that serves the proxy document.
  registerPreloadScript: mockRegisterPreloadScriptMcp,
  protocol: {
    handle: mockProtocolHandleMcp,
  },
  // …and the deny-by-default powerful-feature gate (installDeclaredPermissionGate): both handlers are installed on the per-server session, so the mock must expose them.
  setPermissionRequestHandler: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
};
const mockPluginSession = {
  webRequest: {
    onBeforeRequest: mockOnBeforeRequestPlugin,
  },
  registerPreloadScript: mockRegisterPreloadScriptPlugin,
  protocol: {
    handle: mockProtocolHandlePlugin,
  },
};

import {
  installHtmlPreviewPartitionBlock,
  installMcpAppPartitionPolicy,
  lockRenderHtmlGuest,
} from "../html-preview-partition.js";

const mockSessionApi = {
  fromPartition: vi.fn((partition: string) => {
    if (partition.startsWith(MCP_APP_PARTITION_PREFIX)) return mockMcpSession as unknown as Electron.Session;
    if (partition.startsWith("persist:plugin:")) return mockPluginSession as unknown as Electron.Session;
    return mockSession as unknown as Electron.Session;
  }),
};

function invokeRegisteredHandler(mock: typeof mockOnBeforeRequest, url: string): { cancel: boolean } {
  const handler = mock.mock.calls[0][0] as (
    details: { url: string },
    callback: (result: { cancel: boolean }) => void,
  ) => void;
  let result!: { cancel: boolean };
  handler({ url }, (r) => { result = r; });
  return result;
}

const invokeHandler = (url: string) => invokeRegisteredHandler(mockOnBeforeRequest, url);
const invokeMcpHandler = (url: string) => invokeRegisteredHandler(mockOnBeforeRequestMcp, url);

describe("installHtmlPreviewPartitionBlock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    void installHtmlPreviewPartitionBlock({ setOwnProxy }, mockSessionApi);
  });

  it("installs ONLY the strict inline-only gate on ave-render-html (no boot-time mcp-app install)", () => {
    expect(mockSessionApi.fromPartition).toHaveBeenCalledWith("ave-render-html");
    // The bare `ave-mcp-app` boot install is GONE — per-server partitions are installed lazily in the readUiResource chokepoint instead.
    const partitions = mockSessionApi.fromPartition.mock.calls.map((c) => c[0] as string);
    expect(partitions).toEqual(["ave-render-html"]);
    expect(partitions.some((p) => p.startsWith(MCP_APP_PARTITION_PREFIX))).toBe(false);
    expect(mockOnBeforeRequest).toHaveBeenCalledOnce();
    expect(mockOnBeforeRequestMcp).not.toHaveBeenCalled();
  });

  it("allows data:/blob:/about:blank on the render-html gate", () => {
    expect(invokeHandler("data:text/html;charset=utf-8,hello")).toEqual({ cancel: false });
    expect(invokeHandler("blob:null/abc-123")).toEqual({ cancel: false });
    expect(invokeHandler("about:blank")).toEqual({ cancel: false });
  });

  it("blocks http/https/file/ftp/unknown on the render-html gate", () => {
    expect(invokeHandler("http://example.com/evil")).toEqual({ cancel: true });
    expect(invokeHandler("https://attacker.example/exfil")).toEqual({ cancel: true });
    // CDN hosts are NOT allowed on the render-html partition — only on mcp-app.
    expect(invokeHandler("https://cdn.jsdelivr.net/npm/vue")).toEqual({ cancel: true });
    expect(invokeHandler("file:///etc/passwd")).toEqual({ cancel: true });
    expect(invokeHandler("ftp://ftp.example.com/data")).toEqual({ cancel: true });
    expect(invokeHandler("custom-scheme://something")).toEqual({ cancel: true });
  });

  it("refuses a rendered page every permission, device and download, and gives it no preload", () => {
    const answer = vi.fn();
    mockSession.setPermissionRequestHandler.mock.calls[0][0](null, "media", answer, {});
    expect(answer).toHaveBeenCalledWith(false);
    expect(mockSession.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false);
    expect(mockSession.setDevicePermissionHandler.mock.calls[0][0]()).toBe(false);
    const download = { preventDefault: vi.fn() };
    const [event, onDownload] = mockSession.on.mock.calls[0];
    expect(event).toBe("will-download");
    onDownload(download);
    expect(download.preventDefault).toHaveBeenCalledOnce();
    expect(mockSession.registerPreloadScript).not.toHaveBeenCalled();
  });

  it("keeps a rendered page on its own document and leaves other guests to their owners", () => {
    const guest = (session: unknown) => ({ session, on: vi.fn(), setWindowOpenHandler: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn() });
    const lock = (contents: ReturnType<typeof guest>) => lockRenderHtmlGuest(contents as unknown as Electron.WebContents, mockSessionApi);
    const page = guest(mockSession);
    expect(lock(page)).toBe(true);
    const [event, onNavigate] = page.on.mock.calls[0];
    expect(event).toBe("will-frame-navigate");
    for (const url of ["https://example.com/", "data:text/html,other", "about:blank"]) {
      const navigation = { url, preventDefault: vi.fn() };
      onNavigate(navigation);
      expect(navigation.preventDefault).toHaveBeenCalledOnce();
    }
    expect(page.setWindowOpenHandler.mock.calls[0][0]({ url: "https://example.com/" })).toEqual({ action: "deny" });

    const other = guest(mockMcpSession);
    expect(lock(other)).toBe(false);
    expect(other.on).not.toHaveBeenCalled();

    // Neither is enough without the other.
    expect(setOwnProxy).toHaveBeenCalledExactlyOnceWith(mockSession, { proxyRules: "http://127.0.0.1:9", proxyBypassRules: "<-loopback>" });
    expect(page.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith("disable_non_proxied_udp");
    expect(other.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
  });
});

describe("installMcpAppPartitionPolicy (#885 b1 — lazy per-server partition policy)", () => {
  beforeEach(() => {
    mockOnBeforeRequestMcp.mockClear();
    mockSessionApi.fromPartition.mockClear();
    mockRegisterPreloadScriptMcp.mockClear();
    mockProtocolHandleMcp.mockClear();
    mockMcpSession.setPermissionRequestHandler.mockClear();
    mockMcpSession.setPermissionCheckHandler.mockClear();
  });

  it("installs the network gate on the per-server ave-mcp-app:<hex> partition", () => {
    // Unique serverId avoids the module-level installedMcpAppPartitions Set short-circuit from other tests.
    installMcpAppPartitionPolicy("github-a", mockSessionApi);
    expect(mockSessionApi.fromPartition).toHaveBeenCalledWith(mcpAppPartitionName("github-a"));
    expect(mockOnBeforeRequestMcp).toHaveBeenCalledOnce();
  });

  it("is deny-by-default: blocks UNDECLARED https hosts, including the old hardcoded CDNs", () => {
    // The gate used to hardcode 5 CDNs, which GRANTED hosts no app had declared — the spec's No-Loosening MUST says the host MUST NOT allow undeclared domains.
    installMcpAppPartitionPolicy("github-b", mockSessionApi);
    expect(invokeMcpHandler("https://cdn.jsdelivr.net/npm/vue")).toEqual({ cancel: true });
    expect(invokeMcpHandler("https://unpkg.com/x")).toEqual({ cancel: true });
    expect(invokeMcpHandler("https://attacker.example/exfil")).toEqual({ cancel: true });
    expect(invokeMcpHandler("http://cdn.jsdelivr.net/x")).toEqual({ cancel: true });
    expect(invokeMcpHandler("file:///etc/passwd")).toEqual({ cancel: true });
    // Local inline schemes stay open — not exfiltration channels.
    expect(invokeMcpHandler("data:text/html,x")).toEqual({ cancel: false });
    // The host-owned sandbox-proxy document. Without this the gate cancels the proxy navigation and the card never loads (caught by the real-webview e2e).
    expect(invokeMcpHandler("ave-mcp-app://abc/proxy.html?t=tok")).toEqual({ cancel: false });
  });

  it("opens ONLY the origins that server's own resource declared (CSP ↔ network lockstep)", () => {
    // Previously the CSP could permit a declared `connectDomains` host while this gate silently cancelled it, so declared network access could never actually work.
    _resetMcpAppProxySessions();
    createMcpAppProxySession("github-declared", {
      connectDomains: ["https://api.example.com"],
    });
    installMcpAppPartitionPolicy("github-declared", mockSessionApi);

    expect(invokeMcpHandler("https://api.example.com/v1/data")).toEqual({ cancel: false });
    // A host the resource did NOT declare stays blocked...
    expect(invokeMcpHandler("https://other.example.com/x")).toEqual({ cancel: true });
    // ...and so does another server's declared host (the set is per-server).
    expect(invokeMcpHandler("https://cdn.jsdelivr.net/x")).toEqual({ cancel: true });
  });

  it("registers the host-owned relay frame preload (sandboxed <webview> requirement)", () => {
    // The `preload=` ATTRIBUTE is silently ignored under sandbox=yes and is stripped by the will-attach-webview guards, so the session-level preload is the
    // only path. The path must be host-resolved — an MCP server can never nominate a preload.
    installMcpAppPartitionPolicy("github-preload", mockSessionApi);
    expect(mockRegisterPreloadScriptMcp).toHaveBeenCalledOnce();
    expect(mockRegisterPreloadScriptMcp).toHaveBeenCalledWith({
      type: "frame",
      filePath: expect.stringMatching(/mcp-app-preload\.cjs$/),
    });
  });

  it("registers the ave-mcp-app:// protocol handler that serves the sandbox proxy", () => {
    installMcpAppPartitionPolicy("github-proto", mockSessionApi);
    expect(mockProtocolHandleMcp).toHaveBeenCalledWith("ave-mcp-app", expect.any(Function));
  });

  it("installs BOTH deny-by-default permission handlers on the per-server session", () => {
    // The powerful-feature gate needs the request handler (answers getUserMedia / getCurrentPosition) AND the check handler (answers
    // navigator.permissions.query and Chromium's pre-prompt check). Installing only one leaves the other at Electron's default, which is NOT deny-all.
    installMcpAppPartitionPolicy("github-perms", mockSessionApi);
    expect(mockMcpSession.setPermissionRequestHandler).toHaveBeenCalledOnce();
    expect(mockMcpSession.setPermissionCheckHandler).toHaveBeenCalledOnce();
  });

  it("is idempotent: re-installing the same server does not re-register the gate", () => {
    installMcpAppPartitionPolicy("github-c", mockSessionApi);
    installMcpAppPartitionPolicy("github-c", mockSessionApi);
    expect(mockOnBeforeRequestMcp).toHaveBeenCalledOnce();
  });

  it("distinct servers get distinct partitions (injective encode)", () => {
    installMcpAppPartitionPolicy("srv-x", mockSessionApi);
    installMcpAppPartitionPolicy("srv-y", mockSessionApi);
    const partitions = mockSessionApi.fromPartition.mock.calls.map((c) => c[0] as string);
    expect(partitions).toContain(mcpAppPartitionName("srv-x"));
    expect(partitions).toContain(mcpAppPartitionName("srv-y"));
    expect(mcpAppPartitionName("srv-x")).not.toBe(mcpAppPartitionName("srv-y"));
  });
});

// Read as source: importing the main entry starts the app.
it("locks a rendered page's guest when it is created, before the rules of the other guests", () => {
  const source = readFileSync("src/main.ts", "utf-8");
  const created = source.slice(source.indexOf('app.on("web-contents-created"'));
  expect(created.slice(0, created.indexOf('contents.on("will-navigate"'))).toContain("if (lockRenderHtmlGuest(contents)) return;");
});
