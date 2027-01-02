// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { McpTab } from "../McpTab.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("McpTab empty state", () => {
  it("allows a long configuration path to wrap without hiding its text", async () => {
    const configPath = `/tmp/${"isolated-config-directory-".repeat(12)}/mcp/servers.json`;
    vi.stubGlobal("ave", { mcp: {
      servers: vi.fn(async () => []),
      getConfigs: vi.fn(async () => []),
      getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: {}, servers: {} })),
      getConfigPath: vi.fn(async () => configPath),
    } });
    render(<McpTab />);

    const path = await screen.findByText(configPath);
    expect(path.tagName).toBe("CODE");
    expect(path).toHaveClass("[overflow-wrap:anywhere]");
    expect(path).not.toHaveClass("truncate", "line-clamp-1");
    expect(path.textContent).toBe(configPath);
    expect(path.closest(".border-dashed")).toHaveClass("min-w-0");
  });
});

describe("McpTab remove flow", () => {
  it("offers a write-only key for an installed plugin server without a remove-config action", async () => {
    const id = 'bundled:["agent-plugin","meeting-kit","notes"]';
    const mcp = {
      servers: vi.fn(async () => []),
      getConfigs: vi.fn(async () => [{ id, transport: "http" as const, url: "https://example.test/mcp", auth: "api-key" as const,
        apiKeyHeader: "X-Token", bundled: { kind: "agent-plugin" as const, name: "meeting-kit", server: "notes" } }]),
      getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: {}, servers: {} })),
      getConfigPath: vi.fn(async () => "/tmp/ave-test-fixture/.mcp.json"),
      setApiKey: vi.fn(async () => ({ connected: false, warning: "server did not connect" })),
      removeConfig: vi.fn(),
    };
    vi.stubGlobal("ave", { mcp });
    render(<McpTab />);
    expect(await screen.findByText("플러그인: meeting-kit/notes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "제거" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "키 설정" }));
    fireEvent.change(screen.getByLabelText("API 키 (저장 전용)"), { target: { value: "private-value" } });
    fireEvent.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(mcp.setApiKey).toHaveBeenCalledWith(id, "private-value"));
  });

  it("prevents duplicate remove requests while one is already in flight", async () => {
    const removal = deferred<void>();
    const mcp = {
      servers: vi.fn(async () => []),
      kill: vi.fn(async () => undefined),
      getConfigs: vi.fn(async () => [{ id: "srv-a", transport: "http" as const, url: "https://example.com/mcp" }]),
      getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: {}, servers: {} })),
      getConfigPath: vi.fn(async () => "/tmp/ave-test-fixture/.mcp.json"),
      addConfig: vi.fn(async () => ({ connected: true })),
      removeConfig: vi.fn(() => removal.promise),
    };

    vi.stubGlobal("ave", { mcp });
    render(<McpTab />);

    const removeButton = await screen.findByRole("button", { name: "제거" });
    expect(removeButton.className.split(/\s+/)).toEqual(expect.arrayContaining(["border", "border-destructive-fill", "text-foreground"]));
    fireEvent.click(removeButton);
    fireEvent.click(removeButton);

    expect(mcp.removeConfig).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(removeButton).toBeDisabled());

    removal.resolve();

    await waitFor(() => expect(mcp.getConfigs).toHaveBeenCalledTimes(2));
  });

  it("says that the connection is closed when its removal was not saved", async () => {
    const mcp = {
      servers: vi.fn(async () => []),
      getConfigs: vi.fn(async () => [{ id: "srv-a", transport: "http" as const, url: "https://example.com/mcp" }]),
      getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: {}, servers: {} })),
      getConfigPath: vi.fn(async () => "/tmp/ave-test-fixture/.mcp.json"),
      removeConfig: vi.fn(async () => { throw new Error("Error invoking remote method 'ave:mcp:config:remove': Error: ended-not-saved: EACCES: permission denied"); }),
    };
    vi.stubGlobal("ave", { mcp });
    render(<McpTab />);
    fireEvent.click(await screen.findByRole("button", { name: "제거" }));
    expect(await screen.findByText("연결은 끊었지만 저장하지 못해 서버가 목록에 남아 있습니다. Ave를 다시 시작하면 다시 연결될 수 있습니다.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "제거" })).toBeEnabled();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("McpTab contained quarantine (row 6 disclosure)", () => {
  function installServerState(state: Record<string, unknown>): void {
    vi.stubGlobal("ave", { mcp: {
      servers: vi.fn(async () => [{ id: "srv-a", status: "error", registeredTools: [], ...state }]),
      getConfigs: vi.fn(async () => [{ id: "srv-a", transport: "stdio" as const, command: "server.exe" }]),
      getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: {}, servers: {} })),
      getConfigPath: vi.fn(async () => "/tmp/ave-test-fixture/.mcp.json"),
    } });
  }

  it("says the server cannot reconnect until Ave restarts, before any reconnect attempt", async () => {
    installServerState({ containedQuarantined: true });
    render(<McpTab />);
    const line = await screen.findByTestId("mcp-contained-quarantined-srv-a");
    expect(line).toHaveTextContent("이 서버의 이전 컨테이너 프로세스가 멈췄는지 확인하지 못했습니다");
    expect(line).toHaveTextContent("Ave 를 재시작할 때까지 다시 연결할 수 없습니다");
    expect(line).toHaveAttribute("role", "status");
  });

  it("picks up a quarantine that happens while the tab is open when the window regains focus", async () => {
    const servers = vi.fn()
      .mockResolvedValueOnce([{ id: "srv-a", status: "connected", registeredTools: [] }])
      .mockResolvedValue([{ id: "srv-a", status: "disconnected", registeredTools: [], containedQuarantined: true }]);
    vi.stubGlobal("ave", { mcp: {
      servers,
      getConfigs: vi.fn(async () => [{ id: "srv-a", transport: "stdio" as const, command: "server.exe" }]),
      getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: {}, servers: {} })),
      getConfigPath: vi.fn(async () => "/tmp/ave-test-fixture/.mcp.json"),
    } });
    render(<McpTab />);
    await screen.findByText("srv-a");
    expect(screen.queryByTestId("mcp-contained-quarantined-srv-a")).toBeNull();
    fireEvent.focus(window);
    expect(await screen.findByTestId("mcp-contained-quarantined-srv-a")).toBeInTheDocument();
    expect(servers).toHaveBeenCalledTimes(2);
  });

  it("shows no quarantine line otherwise", async () => {
    installServerState({});
    render(<McpTab />);
    await screen.findByText("srv-a");
    expect(screen.queryByTestId("mcp-contained-quarantined-srv-a")).toBeNull();
  });
});
