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
