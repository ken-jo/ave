import "../../../../test/renderer/setup.js";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { t } from "../../../i18n/runtime.js";
import type { LocalContentSourceView, LocalExecutionReview, PluginStudioApi, StudioDraftView, StudioLocalPreview } from "../../../shared/plugin-studio.js";
import { LocalContentView } from "../tabs/git-marketplace/LocalContentView.js";
import { LocalPluginPackageSheet, PluginStudioView } from "../tabs/git-marketplace/PluginStudioView.js";

describe("Studio review page", () => {
  it("reports an interrupted draft as needing review and blocks local activation and sharing", async () => {
    const view: StudioDraftView = {
      draft: { version: 1, name: "team-kit", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
        parts: [], diagnostics: [], pendingHooks: [], reviewed: { treeDigest: "a".repeat(64), at: "2026-01-01T00:00:00Z" }, writeState: "pending" },
      files: [{ path: "plugin.json", text: JSON.stringify({ version: "1.0.1", description: "A team plugin" }) }],
      treeDigest: "b".repeat(64), reviewStatus: "needs-review", diagnostics: [], connectorStatuses: [],
      components: null, errors: ["Studio draft has an incomplete write; save it again before review"], lint: [],
    };
    const api = { listDrafts: vi.fn(async () => ({ ok: true, value: [view.draft] })),
      availableParts: vi.fn(async () => ({ ok: true, value: { skills: [], routines: [], connectors: [], prompts: [], agents: [] } })),
      readDraft: vi.fn(async () => ({ ok: true, value: view })) } as unknown as PluginStudioApi;
    render(<PluginStudioView api={api} onInstalled={vi.fn()} />);
    expect(screen.getByText(t("pluginStudio.hooksNotComposable"))).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "team-kit" }));
    expect(await screen.findByTestId("plugin-studio:review-status")).toHaveTextContent(t("pluginStudio.needsReview"));
    expect(screen.getByTestId("plugin-studio:run-local")).toBeDisabled();
    expect(screen.getByTestId("plugin-studio:share")).toBeDisabled();
  });

  it("sends a hook approval only after its package-sheet checkbox is selected", async () => {
    const digest = "a".repeat(64);
    const receipt = `0.0.0+t${"c".repeat(64)}`;
    const preview: StudioLocalPreview = { previewId: "one", name: "team-kit", authoredVersion: "winter edition", generatedReceipt: receipt, description: "A team plugin",
      diagnostics: [], incompatible: null,
      files: [{ path: "plugin.json", text: "{}" }], treeDigest: "b".repeat(64), expiresAt: "2026-01-01T00:00:00Z",
      startConfinement: "off", components: { skills: [], prompts: [], agents: [], mcpServers: {}, routineTemplates: [], hooks: [
        { event: "pre", command: ["node", "./server/hook.js"], timeoutMs: 1200, digest },
      ] } };
    const installFromFile = vi.fn(async () => ({ ok: true as const, value: { name: "team-kit", version: "1.0.0", sourceId: null } }));
    render(<LocalPluginPackageSheet api={{ installFromFile } as unknown as PluginStudioApi} preview={preview}
      onClose={vi.fn()} onInstalled={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "team-kit winter edition" })).toBeInTheDocument();
    expect(screen.getByText(t("gitMarketplace.version.generatedReceipt", { receipt }))).toBeInTheDocument();
    expect(screen.getByTestId("plugin-studio:hook-consent:0")).toHaveTextContent("./server/hook.js");
    fireEvent.click(screen.getByTestId("plugin-studio:hook-consent:0").querySelector("[role=checkbox]")!);
    fireEvent.click(screen.getByTestId("plugin-studio:install-confirm"));
    await waitFor(() => expect(installFromFile).toHaveBeenCalledWith("one", [{ kind: "hook", index: 0, digest }]));
  });
});

it("shows the source and scope on the reused card and submits only pending local definitions", async () => {
  const digest = "b".repeat(64);
  const preview: LocalExecutionReview = {
    previewId: "review-token", name: "review", path: "/example/project/.agents/plugins/review", scope: "project",
    startConfinement: "off", pendingHooks: [1], pendingMcp: [],
    components: {
      skills: [], prompts: [], agents: [], mcpServers: {}, routineTemplates: [],
      hooks: [
        { event: "pre", command: ["node", "./server/retained.cjs"], timeoutMs: 1200, digest },
        { event: "pre", command: ["node", "./server/changed.cjs"], timeoutMs: 1200, digest },
      ],
    },
  };
  const approveLocalExecution = vi.fn(async () => ({ ok: true as const, value: [] }));
  const installFromFile = vi.fn();
  render(<LocalPluginPackageSheet api={{ approveLocalExecution, installFromFile } as unknown as PluginStudioApi}
    preview={preview} onClose={vi.fn()} onInstalled={vi.fn()} />);
  expect(screen.getByText(`${t("pluginStudio.localDevelopment")} · ${t("pluginStudio.projectScope")} · ${preview.path}`)).toBeInTheDocument();
  expect(screen.queryByTestId("plugin-studio:hook-consent:0")).toBeNull();
  const changed = screen.getByTestId("plugin-studio:hook-consent:1");
  expect(changed).toHaveTextContent("changed.cjs");
  fireEvent.click(within(changed).getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: t("pluginStudio.applyLocalExecution") }));
  await waitFor(() => expect(approveLocalExecution).toHaveBeenCalledWith("review-token", [{ kind: "hook", index: 1, digest }]));
  expect(installFromFile).not.toHaveBeenCalled();
});

const hookPart = (part: object) => ({ event: "pre", command: ["node", "./hook.js"], timeoutMs: 1200, digest: "c".repeat(64), ...part });
const stdioServer = { transport: "stdio", command: "node", args: ["./server.js"], cwd: ".", digest: "d".repeat(64) };
const remoteServer = { transport: "http", url: "https://example.test/mcp", digest: "e".repeat(64) };

function renderLocalReview(startConfinement: LocalExecutionReview["startConfinement"], mcpServers: object, hooks: object[], pending: Pick<LocalExecutionReview, "pendingMcp" | "pendingHooks">) {
  const preview = { previewId: "token", name: "review", path: "/example/plugins/review", scope: "profile", startConfinement, ...pending,
    components: { skills: [], prompts: [], agents: [], routineTemplates: [], mcpServers, hooks } } as LocalExecutionReview;
  return render(<LocalPluginPackageSheet api={{} as PluginStudioApi} preview={preview} onClose={vi.fn()} onInstalled={vi.fn()} />);
}

it.each(["off", "contained", "contained-or-ask", "contained-or-refused", "ask", "refused"] as const)(
  "says how a local server and a local hook start while the host reports %s", (state) => {
    // Only a hook can be asked about: a server starts outside a chat turn.
    const serverState = state === "contained-or-ask" ? "contained-or-refused" : state;
    for (const [servers, hooks, pending, shown] of [
      [{ notes: stdioServer }, [], { pendingMcp: ["notes"], pendingHooks: [] }, serverState],
      [{ notes: stdioServer }, [hookPart({ handlerType: "http", command: [] })], { pendingMcp: ["notes"], pendingHooks: [] }, serverState],
      [{ notes: stdioServer }, [hookPart({})], { pendingMcp: ["notes"], pendingHooks: [] }, serverState],
      [{}, [hookPart({})], { pendingMcp: [], pendingHooks: [0] }, state],
      [{ notes: stdioServer }, [hookPart({})], { pendingMcp: ["notes"], pendingHooks: [0] }, state],
    ] as const) {
      const view = renderLocalReview(state, servers, [...hooks], { pendingMcp: [...pending.pendingMcp], pendingHooks: [...pending.pendingHooks] });
      expect(screen.getByTestId("component-start-notice").textContent).toBe(t(`gitMarketplace.review.programStart.${shown}`));
      view.unmount();
    }
  });

it("says only that Ave connects when every listed part has a web address, whatever is already approved", () => {
  renderLocalReview("ask", { notes: stdioServer, remote: remoteServer }, [hookPart({ handlerType: "http", command: [] })], { pendingMcp: ["remote"], pendingHooks: [0] });
  expect(screen.getByTestId("component-start-notice").textContent).toBe(t("gitMarketplace.review.remoteStart"));
});

it("revokes only the selected component and refreshes the local source row", async () => {
  const pluginId = "local-agent-plugin/fixture";
  const row: LocalContentSourceView = {
    id: "fixture", path: "/example/project", automatic: false, scope: "project", candidates: ["fixture"], reviews: [],
    approvedComponents: [
      { pluginId, packageName: "fixture", kind: "hook", localId: "0" },
      { pluginId, packageName: "fixture", kind: "mcpServer", localId: "notes" },
    ],
  };
  const listLocalContent = vi.fn(async () => ({ ok: true as const, value: [row] }));
  const setContributionTrust = vi.fn(async () => {
    row.approvedComponents = row.approvedComponents.filter(({ kind }) => kind !== "hook");
    return { ok: true as const, pluginId, kind: "hook" as const, localId: "0", approved: false };
  });
  render(<LocalContentView api={{ listLocalContent } as unknown as PluginStudioApi} setContributionTrust={setContributionTrust} />);
  const hookLabel = `fixture · ${t("pluginStudio.localHookNumber", { number: 1 })}`;
  const hook = await screen.findByText(hookLabel);
  expect(screen.getByText(t("pluginStudio.reloadToReview", { action: t("pluginStudio.reloadLocalContent") }))).toBeInTheDocument();
  const rowElement = hook.parentElement;
  if (!rowElement) throw new Error("Expected a component row");
  fireEvent.click(within(rowElement).getByRole("button", { name: t("pluginConfigTab.contributionTrustRevoke") }));
  await waitFor(() => expect(screen.queryByText(hookLabel)).not.toBeInTheDocument());
  expect(setContributionTrust).toHaveBeenCalledExactlyOnceWith({ pluginId, kind: "hook", localId: "0", approved: false });
  expect(screen.getByText("fixture · notes")).toBeInTheDocument();
});


it.each([false, true])("submits prototype-like MCP names only after explicit selection (%s)", async (approved) => {
  const digest = "a".repeat(64);
  const preview: StudioLocalPreview = {
    previewId: "review-token", name: "team-kit", authoredVersion: null, generatedReceipt: null, description: "A team plugin",
    diagnostics: [{ group: "lost", path: "mcp.json#bad", message: "raw diagnostic probe", mcpDiagnostic: {
      packageName: "team-kit", subject: "mcp.json#bad", severity: "warning", stage: "discovery", reason: "invalid-server",
    } }],
    incompatible: null, files: [], treeDigest: digest, expiresAt: "2026-01-01T00:00:00Z",
    startConfinement: "off", components: { skills: [], prompts: [], agents: [], hooks: [], routineTemplates: [],
      mcpServers: { constructor: { transport: "http" as const, url: "https://example.test/mcp", digest } } },
  };
  const installFromFile = vi.fn(async () => ({ ok: true as const, value: { name: "team-kit", version: "1.0.0", sourceId: null } }));
  render(<LocalPluginPackageSheet api={{ installFromFile } as unknown as PluginStudioApi} preview={preview}
    onClose={vi.fn()} onInstalled={vi.fn()} />);
  expect(screen.getByText("mcp.json#bad")).toBeInTheDocument();
  expect(screen.getByText("mcp.json#bad").parentElement).toHaveTextContent("MCP 서버 선언이 올바르지 않습니다");
  expect(screen.queryByText("raw diagnostic probe")).toBeNull();
  const checkbox = screen.getByRole("checkbox");
  expect(checkbox).not.toBeChecked();
  if (approved) fireEvent.click(checkbox);
  fireEvent.click(screen.getByTestId("plugin-studio:install-confirm"));
  await waitFor(() => expect(installFromFile).toHaveBeenCalledWith("review-token",
    approved ? [{ name: "constructor", digest }] : []));
});
