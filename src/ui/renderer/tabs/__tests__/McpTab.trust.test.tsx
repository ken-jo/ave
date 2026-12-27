// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { McpTab } from "../McpTab.js";
import { getLocale, setLocale, t } from "../../../../i18n/runtime.js";

const config = { id: "local-notes", transport: "stdio" as const, command: "notes-server" };
const fingerprint = "a".repeat(64);
afterEach(() => vi.unstubAllGlobals());

function install(trusted = false, policy: { policyStatus: string; userServersAllowed: boolean } = { policyStatus: "absent", userServersAllowed: true }) {
  let present = true;
  let connected = false;
  const mcp = {
    servers: vi.fn(async () => connected ? [{ id: config.id, status: "connected", registeredTools: [] }] : []),
    getConfigs: vi.fn(async () => present ? [config] : []),
    getConfigPath: vi.fn(async () => "mcp/servers.json"),
    getManagementState: vi.fn(async () => ({ policyPath: "governance/mcp-policy.json", ...policy,
      managedServerIds: [], hasApiKey: {}, servers: { [config.id]: { fingerprint, trusted, arguments: ["--profile", "team alpha"], argumentCount: 2, environmentKeys: ["PROFILE"] } } })),
    startServer: vi.fn(async () => { connected = true; return { connected: true }; }),
    kill: vi.fn(async () => { connected = false; }),
    removeConfig: vi.fn(async () => { present = false; connected = false; }),
    undoRemove: vi.fn(async () => { present = true; }),
  };
  vi.stubGlobal("ave", { mcp });
  return mcp;
}

describe("McpTab server trust", () => {
  it.each([
    ["en", "mcp-stop-timeout", "Saved, restart pending.", "Try stopping it again."],
    ["ko", "mcp-stop-unverified", "저장했지만 서버를 다시 시작하지 못했습니다.", "Ave를 다시 시작"],
  ])("explains saved changes and recovery in %s", async (locale, code, saved, remedy) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const mcp = install(true);
      mcp.startServer.mockImplementationOnce(async () => ({ connected: false, warning: `${code}: refused` }));
      render(<McpTab />);
      fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.reconnect") }));
      await waitFor(() => expect(document.body.textContent).toContain(saved));
      expect(document.body.textContent).toContain(remedy);
      expect(document.body.textContent).not.toContain(code);
    } finally { setLocale(previous); }
  });

  it.each(["mcp-stop-timeout", "mcp-stop-unverified"])("refreshes the badge and explains %s after Stop", async code => {
    const mcp = install(true);
    await mcp.startServer();
    mcp.kill.mockImplementationOnce(async () => {
      mcp.servers.mockImplementation(async () => [{ id: config.id, status: "error", registeredTools: [], lastError: `${code}: refused` }]);
      throw new Error(`${code}: refused`);
    });
    render(<McpTab />);
    fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.killButton") }));
    expect(await screen.findByText(t("mcpTab.statusError"))).toBeVisible();
    expect(screen.queryByText(t("mcpTab.statusConnected"))).toBeNull();
    expect(document.body.textContent).not.toContain(code);
    if (code === "mcp-stop-timeout") {
      fireEvent.click(screen.getByRole("button", { name: t("mcpTab.killButton") }));
      await waitFor(() => expect(mcp.kill).toHaveBeenCalledTimes(2));
    } else {
      expect(document.body.textContent).toMatch(/restart Ave|Ave.*다시 시작/i);
      expect(screen.queryByRole("button", { name: t("mcpTab.killButton") })).toBeNull();
    }
  });

  it("shows policy before editing and reviews exact command and arguments before first start", async () => {
    const mcp = install();
    render(<McpTab />);
    expect(await screen.findByTestId("mcp-policy-state")).toHaveTextContent(t("mcpTab.policyUserTrustAllowed"));
    fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.reviewAndStart") }));
    const review = screen.getByRole("group", { name: t("mcpTab.trustReviewTitle") });
    expect(review).toHaveTextContent('notes-server "--profile" "team alpha"');
    expect(review).toHaveTextContent("PROFILE");
    expect(mcp.startServer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t("mcpTab.trustAndStart") }));
    await waitFor(() => expect(mcp.startServer).toHaveBeenCalledExactlyOnceWith(config.id, fingerprint));
  });

  it.each([
    ["pending-review", "mcpTab.policyPendingReview"],
    ["invalid", "mcpTab.policyInvalid"],
  ] as const)("says why user trust is blocked while the policy file is %s", async (policyStatus, key) => {
    install(false, { policyStatus, userServersAllowed: false });
    render(<McpTab />);
    const state = await screen.findByTestId("mcp-policy-state");
    expect(state).toHaveTextContent(t(key));
    expect(state).not.toHaveTextContent(t("mcpTab.policyUserTrustBlocked"));
  });

  it("reconnects a trusted stopped server without asking for a second trust decision", async () => {
    const mcp = install(true);
    render(<McpTab />);
    fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.reconnect") }));
    await waitFor(() => expect(mcp.startServer).toHaveBeenCalledExactlyOnceWith(config.id, undefined));
    expect(screen.queryByRole("group", { name: t("mcpTab.trustReviewTitle") })).toBeNull();
  });

  it.each([
    ["en", "mcp-access-ave-home", "To protect settings, sign-ins and other servers' data, you can't select Ave's data folder, its subfolders or its parent folders as write folders. Choose a different folder."],
    ["ko", "mcp-access-ave-home", "설정과 로그인 정보, 다른 서버의 데이터를 보호하기 위해 Ave 데이터 폴더와 그 상위·하위 폴더는 쓰기 폴더로 지정할 수 없습니다. 다른 폴더를 선택하세요."],
    ["en", "mcp-access-folder-missing", "One of the write folders does not exist. Check the path or create the folder first."],
    ["ko", "mcp-access-folder-missing", "입력한 쓰기 폴더 중에 존재하지 않는 폴더가 있습니다. 경로를 확인하거나 폴더를 먼저 만드세요."],
    ["en", "mcp-command-relative-path", "Use an absolute path or a program name on PATH."],
    ["ko", "mcp-command-relative-path", "절대 경로나 PATH에 있는 프로그램 이름을 사용하세요."],
    ["en", "mcp-command-batch-file", "Ave can't start Windows batch files (.cmd or .bat). Enter npx, or node with the full path of the tool's .js file as the first argument."],
    ["ko", "mcp-command-batch-file", "Ave는 Windows 배치 파일(.cmd, .bat)을 실행할 수 없습니다. npx를 입력하거나, node를 입력하고 첫 번째 인수에 도구의 .js 파일 전체 경로를 넣으세요."],
  ])("shows actionable reconnect guidance in %s for %s", async (locale, code, guidance) => {
    const previousLocale = getLocale();
    setLocale(locale);
    try {
      const mcp = install(true);
      mcp.startServer.mockRejectedValueOnce(new Error(`Error invoking remote method 'ave:mcp:start-server': Error: ${code}: Command refused.`));
      render(<McpTab />);
      fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.reconnect") }));
      expect(await screen.findByText(guidance)).toBeVisible();
    } finally {
      setLocale(previousLocale);
    }
  });

  it.each([
    ["en", "mcp-isolation-forced", "A local setting requires extension isolation."],
    ["ko", "mcp-isolation-forced", "로컬 설정에서 확장 프로그램 격리를 강제하고 있습니다."],
    ["en", "mcp-confined-ancestor", "The parent process requires isolation."],
    ["ko", "mcp-confined-ancestor", "상위 프로세스의 격리를 유지해야 합니다."],
  ])("explains %s refusal for %s", async (locale, code, reason) => {
    const previous = getLocale();
    setLocale(locale);
    try {
      const mcp = install(true);
      mcp.startServer.mockRejectedValueOnce(new Error(`${code}: refused`));
      render(<McpTab />);
      fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.reconnect") }));
      expect(await screen.findByText(reason)).toBeVisible();
    } finally { setLocale(previous); }
  });

  it("offers undo after remove and restores through main without reading secrets", async () => {
    const mcp = install(true);
    render(<McpTab />);
    fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.removeButton") }));
    fireEvent.click(await screen.findByRole("button", { name: t("mcpTab.undoRemove") }));
    await waitFor(() => expect(mcp.undoRemove).toHaveBeenCalledExactlyOnceWith(config.id));
    expect(await screen.findByText(config.id)).toBeVisible();
  });
});

it("names every blocked site and unavailable write folder", async () => {
  const mcp = install(true);
  const state = await mcp.getManagementState();
  Object.assign(state.servers[config.id], { blockedSites: ["cdn.example.test", "fonts.example.test"], unavailableFolders: ["/data/notes"] });
  mcp.getManagementState.mockResolvedValue(state);
  render(<McpTab />);
  expect(await screen.findByText(t("mcpTab.blockedSites", { sites: "cdn.example.test, fonts.example.test" }))).toBeVisible();
  expect(screen.getByText(t("mcpTab.unavailableFolders", { folders: "/data/notes" }))).toBeVisible();
});

it("reviews the host choice and displays the effective route", async () => {
  const mcp = install(true);
  const state = await mcp.getManagementState();
  const summary = state.servers[config.id];
  const image = { path: "/opt/notes", identity: "c".repeat(64) };
  Object.assign(summary, { route: "unconfined", image, offReviewId: "review" });
  mcp.getManagementState.mockResolvedValue(state);
  render(<McpTab />);
  const control = await screen.findByRole("combobox", { name: t("mcpTab.confinement") });
  expect(control).toHaveValue("inherit");
  expect(screen.getByText(t("mcpTab.unconfined"))).toBeVisible();
  fireEvent.change(control, { target: { value: "off" } });
  expect(await screen.findByText(t("mcpTab.offReview"))).toBeVisible();
  expect(mcp.getManagementState).toHaveBeenCalledWith(config.id);
  expect(screen.getByText(image.path)).toBeVisible();
  expect(mcp.startServer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: t("mcpTab.confirmOff") }));
  await waitFor(() => expect(mcp.startServer).toHaveBeenCalledWith(config.id, fingerprint, { mode: "off", image: image.identity, reviewId: "review" }));
  expect(screen.getByText(t("mcpTab.unconfined"))).toBeVisible();
});

it.each([["restart", "mcpTab.restartRequired"], ["checking", "mcpTab.checking"]] as const)("shows %s while a required route is pending", async (route, label) => {
  const mcp = install(true);
  const state = await mcp.getManagementState();
  Object.assign(state.servers[config.id], { route: "unconfined" });
  mcp.getManagementState.mockResolvedValue(state);
  mcp.startServer.mockImplementation(async () => {
    Object.assign(state.servers[config.id], { route });
    return { connected: false, pending: route };
  });
  render(<McpTab />);
  fireEvent.change(await screen.findByRole("combobox", { name: t("mcpTab.confinement") }), { target: { value: "on" } });
  fireEvent.click(screen.getByRole("button", { name: t("mcpTab.saveRoute") }));
  await waitFor(() => expect(mcp.startServer).toHaveBeenCalledWith(config.id, fingerprint, { mode: "on" }));
  await waitFor(() => expect(screen.getAllByText(t(label)).length).toBeGreaterThan(0));
});
