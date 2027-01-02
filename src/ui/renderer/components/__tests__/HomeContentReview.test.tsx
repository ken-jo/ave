// @vitest-environment jsdom
import "../../../../../test/renderer/setup.ts";
import { describe, it, expect, vi, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HomeContentReview } from "../permissions/HomeContentReview.js";
import { t } from "../../../../i18n/index.js";
import type { AveHomeTrustReviewView } from "../../../../shared/ave-home-trust.js";

afterEach(() => { cleanup(); vi.restoreAllMocks(); delete (window as unknown as { ave?: unknown }).ave; });

function review(overrides: Partial<AveHomeTrustReviewView> = {}): AveHomeTrustReviewView {
  return {
    snapshotId: "snap-1",
    state: "bootstrapped:false",
    rows: [
      { key: "mcp/servers.json", path: "/home/u/.ave/mcp/servers.json", kind: "file", hash: "a".repeat(64), reason: "new", approvable: true, summary: "files: mcp-files" },
      { key: "skills/linked", path: "/home/u/.ave/skills/linked", kind: "entry", reason: "link", approvable: false },
    ],
    approveAllOffered: true,
    pendingAtBoot: true,
    extensionsConfined: true,
    ...overrides,
  };
}

function install(first: AveHomeTrustReviewView | null, after: AveHomeTrustReviewView | null = first) {
  const homeTrustReview = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(after);
  const homeTrustApprove = vi.fn(async () => ({ ok: true, approved: 1 }));
  const homeTrustRemove = vi.fn(async () => ({ ok: true }));
  const changed = new Set<() => void>();
  const onHomeTrustReviewChanged = vi.fn((cb: () => void) => { changed.add(cb); return () => { changed.delete(cb); }; });
  (window as unknown as { ave: unknown }).ave = { permission: { homeTrustReview, homeTrustApprove, homeTrustRemove, onHomeTrustReviewChanged } };
  return { homeTrustReview, homeTrustApprove, homeTrustRemove, changed: () => { for (const cb of changed) cb(); } };
}

describe("HomeContentReview", () => {
  it("renders nothing when no content is pending", async () => {
    const api = install(null);
    const { container } = render(<HomeContentReview />);
    await waitFor(() => expect(api.homeTrustReview).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="home-trust-review"]')).toBeNull();
  });

  it("re-reads the review when main says it changed, so a row found after boot appears without reopening it", async () => {
    const api = install(review({ rows: [] }), review());
    render(<HomeContentReview />);
    await waitFor(() => expect(api.homeTrustReview).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByTestId("home-trust-row")).toHaveLength(0);
    await act(async () => { api.changed(); });
    await waitFor(() => expect(screen.getAllByTestId("home-trust-row")).toHaveLength(2));
  });

  it.each([
    ["permissions.json", "permissions.json", "permissionsTab.homeTrustReasonRulesDamaged"],
    [`permissions/project-rules/${"3f".repeat(32)}.json`, "permissions/project-rules/3f3f3f3f….json", "permissionsTab.homeTrustReasonProjectRulesDamaged"],
  ])("says what damaged rules in %s stop, and that removal keeps a copy", async (key, shown, reason) => {
    install(review({ approveAllOffered: false, rows: [
      { key, path: `/home/u/.ave/${key}`, kind: "file", hash: "a".repeat(64), reason: "changed", approvable: false, damaged: true },
    ] }));
    render(<HomeContentReview />);
    expect(await screen.findByTestId("home-trust-row")).toHaveTextContent(`${shown}${t(reason)}`);
    fireEvent.click(screen.getByTestId("home-trust-remove"));
    expect(await screen.findByText(t("permissionsTab.homeTrustRemoveDamagedDescription", { path: shown }))).toBeInTheDocument();
  });

  it("says that a damaged list cannot be used and offers only removal", async () => {
    install(review({ approveAllOffered: false, rows: [
      { key: "plugins/registry.json", path: "/home/u/.ave/plugins/registry.json", kind: "file", hash: "a".repeat(64), reason: "changed", approvable: false, damaged: true },
    ] }));
    render(<HomeContentReview />);
    const row = await screen.findByTestId("home-trust-row");
    expect(row).toHaveTextContent(t("permissionsTab.homeTrustReasonDamaged"));
    expect(row).not.toHaveTextContent(t("permissionsTab.homeTrustReasonChanged"));
    expect(screen.queryByTestId("home-trust-approve")).toBeNull();
    expect(screen.getByTestId("home-trust-remove")).toBeInTheDocument();
  });

  it("shows each row with its reason and masked summary, and offers Approve only where allowed", async () => {
    install(review());
    render(<HomeContentReview />);
    await screen.findByTestId("home-trust-review");
    const rows = screen.getAllByTestId("home-trust-row");
    expect(rows.map((row) => row.dataset.key)).toEqual(["mcp/servers.json", "skills/linked"]);
    expect(rows[0]!.textContent).toContain(t("permissionsTab.homeTrustReasonNew"));
    expect(rows[0]!.textContent).toContain("files: mcp-files");
    expect(rows[1]!.textContent).toContain(t("permissionsTab.homeTrustReasonLink"));
    expect(rows[0]!.querySelector('[data-testid="home-trust-approve"]')).not.toBeNull();
    expect(rows[1]!.querySelector('[data-testid="home-trust-approve"]')).toBeNull();
  });

  it("approves all with the served snapshot and then asks for a restart", async () => {
    const api = install(review(), review({ rows: [], approveAllOffered: false }));
    render(<HomeContentReview />);
    const approveAll = await screen.findByTestId("home-trust-approve-all");
    await act(async () => { fireEvent.click(approveAll); });
    expect(api.homeTrustApprove).toHaveBeenCalledWith("snap-1");
    await screen.findByTestId("home-trust-restart-hint");
  });

  it("hides Approve all when the host does not offer it", async () => {
    install(review({ approveAllOffered: false }));
    render(<HomeContentReview />);
    await screen.findByTestId("home-trust-review");
    expect(screen.queryByTestId("home-trust-approve-all")).toBeNull();
  });

  it("removes only after the confirmation", async () => {
    const api = install(review());
    render(<HomeContentReview />);
    const removes = await screen.findAllByTestId("home-trust-remove");
    fireEvent.click(removes[1]!);
    expect(api.homeTrustRemove).not.toHaveBeenCalled();
    const confirm = await screen.findByTestId("home-trust-remove-confirm");
    await act(async () => { fireEvent.click(confirm); });
    expect(api.homeTrustRemove).toHaveBeenCalledWith("snap-1", "skills/linked");
  });

  it("offers a permission repair, never removal, for a row whose only problem is another account's access", async () => {
    const readable = { key: "memories/MEMORY.md", path: "/home/u/.ave/memories/MEMORY.md", kind: "file", reason: "foreign-read", approvable: false } as const;
    const writable = { key: "AGENTS.md", path: "/home/u/.ave/AGENTS.md", kind: "file", reason: "foreign-access", approvable: false } as const;
    const access = review({ rows: [readable, writable] });
    const repaired = review({ rows: [{ ...readable, accessRepaired: true }, writable] });
    install(access, repaired);
    const homeTrustRepairAccess = vi.fn(async () => ({ ok: true }));
    (window as unknown as { ave: { permission: Record<string, unknown> } }).ave.permission.homeTrustRepairAccess = homeTrustRepairAccess;
    render(<HomeContentReview />);
    await screen.findByTestId("home-trust-review");
    expect(screen.getAllByTestId("home-trust-row").map((row) => row.textContent)).toEqual([
      expect.stringContaining(t("permissionsTab.homeTrustReasonForeignRead")),
      expect.stringContaining(t("permissionsTab.homeTrustReasonForeignAccess")),
    ]);
    const [repairRead, repairWrite] = screen.getAllByTestId("home-trust-repair-access");
    expect(repairWrite).toBeTruthy();
    await act(async () => { if (repairRead) fireEvent.click(repairRead); });
    expect(homeTrustRepairAccess).toHaveBeenCalledWith("snap-1", "memories/MEMORY.md");
    await screen.findByTestId("home-trust-access-repaired");
    expect(screen.getAllByTestId("home-trust-repair-access")).toHaveLength(1);
  });

  it("names the whole-folder row and its entries, with a repair and no removal", async () => {
    const folder = { key: ".", path: "/home/u/.ave", kind: "entry", reason: "foreign-read", approvable: false, scope: "home", summary: "sessions, audit" } as const;
    install(review({ rows: [folder] }));
    render(<HomeContentReview />);
    const row = await screen.findByTestId("home-trust-row");
    expect(row.textContent).toContain(t("permissionsTab.homeTrustWholeFolder"));
    expect(row.textContent).toContain("sessions, audit");
    expect(screen.getByTestId("home-trust-repair-access")).toBeTruthy();
    expect(screen.queryByTestId("home-trust-remove")).toBeNull();
  });

  it("offers a repair for a whole-folder row whose scan could not read every entry", async () => {
    const folder = { key: ".", path: "/home/u/.ave", kind: "entry", reason: "inheritance-unchecked", approvable: false, scope: "home" } as const;
    install(review({ rows: [folder] }));
    render(<HomeContentReview />);
    const row = await screen.findByTestId("home-trust-row");
    expect(row.textContent).toContain(t("permissionsTab.homeTrustReasonInheritanceUnchecked"));
    expect(screen.getByTestId("home-trust-repair-access")).toBeTruthy();
    expect(screen.queryByTestId("home-trust-remove")).toBeNull();
  });

  it("says why nothing can be reviewed while config/ requires recovery", async () => {
    install(review({ rows: [], approveAllOffered: false, unavailable: "recovery", state: undefined, configurationFolder: "/home/u/.ave/config" }));
    render(<HomeContentReview />);
    const text = (await screen.findByTestId("home-trust-unavailable")).textContent;
    expect(text).toBe(t("permissionsTab.homeTrustUnavailableRecovery", { path: "/home/u/.ave/config" }));
    expect(text).toContain("/home/u/.ave/config");
  });

  it("claims isolated extensions only when a confinement backend runs them", async () => {
    install(review());
    render(<HomeContentReview />);
    await screen.findByTestId("home-trust-review");
    expect(screen.getByText(t("permissionsTab.homeTrustDescription"))).toBeTruthy();
    cleanup();
    install(review({ extensionsConfined: false }));
    render(<HomeContentReview />);
    await screen.findByTestId("home-trust-review");
    expect(screen.getByText(t("permissionsTab.homeTrustDescriptionUnconfined"))).toBeTruthy();
    expect(screen.getByText(/이번 실행에서는 확장 격리를 사용할 수 없습니다/)).toBeTruthy();
    expect(screen.queryByText(t("permissionsTab.homeTrustDescription"))).toBeNull();
  });

  it("shows the host's refusal message", async () => {
    const api = install(review());
    api.homeTrustApprove.mockResolvedValueOnce({ ok: false, error: "stale", message: "The review changed. Reopen it and try again." } as never);
    render(<HomeContentReview />);
    const approves = await screen.findAllByTestId("home-trust-approve");
    await act(async () => { fireEvent.click(approves[0]!); });
    expect((await screen.findByTestId("home-trust-error")).textContent).toBe("The review changed. Reopen it and try again.");
  });
});
