import "../../../../../test/renderer/setup.js";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RolesTab } from "../RolesTab.js";
import type { AveApi } from "../../types.js";
import { SavedToastProvider } from "../../context/SavedToastContext.js";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import { t } from "../../../../i18n/runtime.js";

function renderRolesTab(api: Record<string, unknown>) {
  return render(
    <SavedToastProvider value={vi.fn()}>
      <RolesTab api={api as unknown as AveApi} />
    </SavedToastProvider>,
  );
}

describe("RolesTab — long-term memory consolidation", () => {
  it("runs manual consolidation and reports an updated global or project scope", async () => {
    const { api } = makeMockAveApi();
    api.memoryRefreshLongTerm.mockResolvedValue({
      ok: true,
      global: { status: "up-to-date", sourceCount: 2 },
      project: { status: "updated", sourceCount: 1, consolidatedAt: "2026-08-02T00:00:00.000Z" },
    });
    renderRolesTab(api);

    fireEvent.click(await screen.findByTestId("roles-tab:refresh-long-term-memory"));

    await waitFor(() => expect(api.memoryRefreshLongTerm).toHaveBeenCalledOnce());
    expect(await screen.findByText("장기 기억 통합을 완료했습니다.")).toBeInTheDocument();
  });

  it("keeps service failures localized instead of exposing host error details", async () => {
    const { api } = makeMockAveApi();
    api.memoryRefreshLongTerm.mockResolvedValue({
      ok: false,
      error: "memory-consolidation-service-unavailable",
    });
    renderRolesTab(api);

    fireEvent.click(await screen.findByTestId("roles-tab:refresh-long-term-memory"));

    expect(await screen.findByText("장기 기억 통합 서비스를 사용할 수 없습니다.")).toBeInTheDocument();
  });
});

describe("RolesTab — instructions, not memories", () => {
  it("labels the MEMORY.md editors as 지침 and offers no direct memory save", async () => {
    const { api } = makeMockAveApi();
    renderRolesTab(api);

    expect(await screen.findByText("지침 (MEMORY.md)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "지침 저장" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("긴급 지침 (500자 내외)")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("상세 기억 제목")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "상세 기억 저장" })).not.toBeInTheDocument();
    expect("memorySaveEntry" in api).toBe(false);
  });
});

describe("RolesTab home instructions", () => {
  it("loads the editor text and saves the draft against its baseline", async () => {
    const { api } = makeMockAveApi();
    renderRolesTab(api);
    const editor = await screen.findByTestId("roles-tab:agents-editor");
    await waitFor(() => expect(editor).toHaveValue("# Agents"));
    expect(screen.getByText(t("rolesTab.agentsManagedHint"))).toBeVisible();
    fireEvent.change(editor, { target: { value: "# Revised" } });
    fireEvent.click(screen.getByRole("button", { name: t("rolesTab.saveAgentsButton") }));
    await waitFor(() => expect(api.memoryUpdateAgentsMd).toHaveBeenCalledWith("a".repeat(64), "# Revised"));
  });

  it("shows one localized refusal and keeps the file available in the editor", async () => {
    const { api } = makeMockAveApi();
    const text = "Keep user text\n<!-- AVE:END MANAGED -->";
    api.memoryGetAgentsMd.mockResolvedValue({ ok: true, document: { text, baseline: "a".repeat(64) }, refreshStatus: "invalid-markers" });
    renderRolesTab(api);
    const label = t("rolesTab.agentsInvalidMarkers");
    expect(await screen.findByText(label)).toBeVisible();
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.getByTestId("roles-tab:agents-editor")).toHaveValue(text);
  });

  it("shows the size refusal and keeps the editor draft", async () => {
    const { api } = makeMockAveApi();
    api.memoryUpdateAgentsMd.mockResolvedValueOnce({ ok: false, error: "agents-doc-too-large" });
    renderRolesTab(api);
    const editor = await screen.findByTestId("roles-tab:agents-editor");
    await waitFor(() => expect(editor).toHaveValue("# Agents"));
    fireEvent.change(editor, { target: { value: "# My draft" } });
    fireEvent.click(screen.getByRole("button", { name: t("rolesTab.saveAgentsButton") }));
    expect(await screen.findByText("AGENTS.md는 16 MiB 이하여야 합니다.")).toBeVisible();
    expect(editor).toHaveValue("# My draft");
  });

  it("keeps a stale draft while reloading the new file and lets the user recover it", async () => {
    const { api } = makeMockAveApi();
    api.memoryUpdateAgentsMd.mockResolvedValueOnce({ ok: false, error: "agents-doc-changed" });
    renderRolesTab(api);
    const editor = await screen.findByTestId("roles-tab:agents-editor");
    await waitFor(() => expect(editor).toHaveValue("# Agents"));
    fireEvent.change(editor, { target: { value: "# My draft" } });
    fireEvent.click(screen.getByRole("button", { name: t("rolesTab.saveAgentsButton") }));
    expect(await screen.findByText(t("formatIpcError.agentsDocChanged"))).toBeVisible();
    expect(editor).toHaveValue("# My draft");

    api.memoryGetAgentsMd.mockResolvedValue({ ok: true, document: { text: "# External edit", baseline: "c".repeat(64) }, refreshStatus: null });
    fireEvent.click(screen.getByRole("button", { name: t("rolesTab.reloadAgentsButton") }));
    await waitFor(() => expect(editor).toHaveValue("# External edit"));
    fireEvent.click(screen.getByRole("button", { name: t("rolesTab.restoreAgentsDraftButton") }));
    expect(editor).toHaveValue("# My draft");
    fireEvent.click(screen.getByRole("button", { name: t("rolesTab.saveAgentsButton") }));
    await waitFor(() => expect(api.memoryUpdateAgentsMd).toHaveBeenLastCalledWith("c".repeat(64), "# My draft"));
  });

  it("displays read-only offers for skills and role prompts", async () => {
    const { api } = makeMockAveApi();
    api.homeDocsStatus.mockResolvedValue({
      markers: ["skills/guide.md", "prompts/reviewer.md"].map((sourcePath) => ({
        sourcePath,
        markerPath: `${sourcePath}.new`,
        sourceDisplayPath: `~/.ave/${sourcePath}`,
        markerDisplayPath: `~/.ave/${sourcePath}.new`,
      })),
    });
    renderRolesTab(api);
    expect(await screen.findByText("~/.ave/skills/guide.md.new")).toBeVisible();
    expect(screen.getByText("~/.ave/prompts/reviewer.md.new")).toBeVisible();
    expect(screen.getAllByText(t("rolesTab.markerReadOnlyNote"))).toHaveLength(2);
  });
});

describe("RolesTab accessible editors", () => {
  it("gives every visible text editor an accessible name", async () => {
    const { api } = makeMockAveApi();
    renderRolesTab(api);
    await screen.findByTestId("roles-tab:agents-editor");
    const editors = screen.getAllByRole("textbox");
    expect(editors.length).toBeGreaterThanOrEqual(6);
    for (const editor of editors) expect(editor).toHaveAccessibleName();
  });
});
