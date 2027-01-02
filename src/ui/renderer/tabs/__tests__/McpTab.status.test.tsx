// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";
import type { McpServerState } from "../../../../mcp/types.js";
import { McpTab } from "../McpTab.js";

const originalLocale = getLocale();

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale(originalLocale);
});

it.each([
  ["en", { connected: "Connected", connecting: "Connecting", disconnected: "Not connected", error: "Connection error" }],
  ["ko", { connected: "연결됨", connecting: "연결 중", disconnected: "연결 안 됨", error: "연결 오류" }],
] as const)("names each connection status in %s", async (locale, labels) => {
  setLocale(locale);
  const states = (Object.keys(labels) as McpServerState["status"][]).map((status): McpServerState =>
    ({ id: `notes-${status}`, status, registeredTools: [], ...(status === "error" ? { lastError: "mcp-trust-stale: Server installation changed" } : {}) }));
  vi.stubGlobal("ave", { mcp: {
    servers: vi.fn(async () => states),
    getConfigs: vi.fn(async () => states.map(({ id }) => ({ id, transport: "http", url: "https://example.com/mcp" }))),
    getManagementState: vi.fn(async () => null),
    getConfigPath: vi.fn(async () => "mcp/servers.json"),
  } });
  const { container } = render(<McpTab />);
  for (const { id, status } of states) {
    await waitFor(() => expect(container.querySelector(`[data-mcp-server-id="${id}"]`)?.textContent).toContain(`${id}${labels[status]}http`));
  }
  expect(container.querySelector('[data-mcp-server-id="notes-error"]')?.textContent).toContain(t("mcpTab.trustStale"));
});

it.each([
  ["en", "mcp-isolated-exit: MCP server exited", ["The server ended while isolated, before it answered. A folder or site it needs may not be allowed. Check Settings → MCP servers → Server confinement."]],
  ["ko", "mcp-isolated-exit: MCP server exited", ["서버가 격리된 상태에서 응답하기 전에 종료되었습니다. 서버에 필요한 폴더나 사이트가 허용되지 않았을 수 있습니다. 설정 → MCP 서버 → 서버 격리에서 확인하세요."]],
  ["en", "mcp-package-start-failed:executable-unavailable", ["MCP executable is unavailable"]],
  ["ko", "mcp-package-start-failed:executable-unavailable", ["MCP 실행 파일을 사용할 수 없습니다"]],
  ["ko", "mcp-package-start-failed:connection_failed", ["MCP 서버 연결에 실패했습니다"]],
  ["en", 'mcp-name-in-the-way:{"name":".vscode","folder":"D:\\\\data"}', ["D:\\data contains .vscode, which keeps this server from starting. Move or delete .vscode, then turn the extension or server off and on again."]],
  ["ko", 'mcp-name-in-the-way:{"name":".vscode","folder":"D:\\\\data"}', ["D:\\data 폴더에 .vscode이(가) 있어 서버를 시작하지 못했습니다. .vscode을(를) 옮기거나 삭제한 다음 익스텐션이나 서버를 껐다가 다시 켜세요."]],
  ["en", "mcp-isolation-refused: probe failed", ["probe failed", "The server was not started because its isolation could not be set up. Check Settings → MCP servers → Server confinement."]],
  ["ko", "mcp-isolation-refused: probe failed", ["probe failed", "격리를 준비하지 못해 서버를 시작하지 않았습니다. 설정 → MCP 서버 → 서버 격리에서 확인하세요."]],
] as const)("explains in %s a start that isolation ended (%s)", async (locale, lastError, texts) => {
  setLocale(locale);
  vi.stubGlobal("ave", { mcp: {
    servers: vi.fn(async () => [{ id: "notes", status: "error", registeredTools: [], lastError }]),
    getConfigs: vi.fn(async () => [{ id: "notes", transport: "stdio", command: "notes-server" }]),
    getManagementState: vi.fn(async () => null),
    getConfigPath: vi.fn(async () => "mcp/servers.json"),
  } });
  const { container } = render(<McpTab />);
  for (const text of texts) await waitFor(() => expect([...container.querySelectorAll("p")].map(node => node.textContent)).toContain(text));
  const guidance = [...container.querySelectorAll("p")].find(node => node.textContent === texts.at(-1));
  expect(guidance).not.toHaveClass("line-clamp-2");
  expect(container.textContent).not.toContain(lastError.split(":")[0]);
});
