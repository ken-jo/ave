import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { setLocale } from "../../i18n/index.js";
import type { TailnetControllerAuthority } from "../../shared/chat-origin.js";
import type { ApprovalCardContent, RequestedOutputCardView } from "../../shared/requested-output-card.js";
import { buildSingleFlightAgentActionApprover } from "../agent-action-approver.js";
import { createElicitationResolverFactory } from "../../mcp/mcp-elicitation-resolver.js";
import { runWithAgentObservationTurn } from "../../tools/agent-observation-context.js";
import { applyPermissionModeCommand } from "../permission-mode-apply.js";
import { ApprovalGate, type ApprovalDecision, type ApprovalRequest, type ApprovalRequestInput } from "../approval-gate.js";
import type { RequestedOutputPage } from "../requested-output-approval.js";

const CHAT = "chat-on-the-page";

beforeEach(() => setLocale("en"));
afterEach(() => { vi.useRealTimers(); });

/** A phone that is paired on paper only. */
function phone(sessionId = CHAT, id = "phone-page") {
  const connection = remoteConnectionFixture({ phone: true, share: id });
  const isCurrent = () => connection.pairing.current;
  const page: RequestedOutputPage = {
    id, login: "owner@example.com", authority: { isCurrent, refreshCurrent: async () => isCurrent() }, canViewProject: () => false,
    conversation: { sessionId, controller: connection.authority as TailnetControllerAuthority },
  };
  return { ...connection, page };
}

function desk() {
  const cards: ApprovalRequest[] = [];
  const surface = testSurface({ isDestroyed: () => false, send: (_channel: string, card: ApprovalRequest) => { if (card?.hmac) cards.push(card); } });
  const gate = new ApprovalGate(surface, undefined, 0);
  onTestFinished(() => gate.disposeAll());
  const answer = (choice: ApprovalDecision["choice"]) =>
    gate.resolveFromDesktopRenderer(cards[0].id, { requestId: cards[0].id, choice, nonce: cards[0].nonce, hmac: cards[0].hmac }, surface);
  return { gate, cards, answer };
}

/** As `--serve`: no window exists. */
function serve() {
  const gate = new ApprovalGate(null, undefined, 0, undefined, { onDenied: vi.fn() });
  onTestFinished(() => gate.disposeAll());
  return gate;
}

let nextId = 0;
const ask = (extra: Partial<ApprovalRequestInput> = {}): ApprovalRequestInput => ({
  id: `00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`, category: "tool", kind: "tool", toolName: "calendar_create", toolCategory: "write",
  args: { title: "Team lunch" }, reason: "needs an answer", source: "mcp", createdAt: 1, trustOrigin: "llm-tool-arg", sessionId: CHAT, ...extra,
});

const START: Partial<ApprovalRequestInput> = {
  kind: "extension-start", toolName: "extension_start", source: "builtin", allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, forceExplicit: true,
  args: { isolation: "none", starts: [{ id: "start-1", label: "Weather", kind: "worker", cause: "no-backend" }] },
};

type Shown = Extract<RequestedOutputCardView, { handle: string }> & { content: ApprovalCardContent };
function shown(gate: ApprovalGate, page: RequestedOutputPage): Shown {
  const card = gate.listRequestedOutputCards(page).find((view) => "handle" in view);
  if (!card || !("handle" in card) || !("kind" in card.content) || card.content.kind !== "approval") throw new Error("Expected an approval card on the page");
  return card as Shown;
}

describe("approval cards of the conversation a paired page shows", () => {
  it("lists a card the window asked, answers it, and takes it down there", async () => {
    const { gate, cards } = desk();
    const { page } = phone();
    const decided = gate.requestAndWait(ask());
    const card = shown(gate, page);
    expect(cards).toHaveLength(1);
    expect(card.content).toMatchObject({ kind: "approval", choices: ["deny-once", "allow-once"], argsText: expect.stringContaining("Team lunch") });
    expect(JSON.stringify(card.content)).not.toContain(cards[0].hmac);
    expect(JSON.stringify(card.content)).not.toContain(cards[0].nonce);
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", page)).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject({ choice: "allow-once" });
    expect(gate.listRequestedOutputCards(page)).toEqual([{ requestId: card.requestId, resolvedBy: "tailnet-surface" }]);
  });

  it("keeps the same content between two looks, so the page can still be given it", async () => {
    const { gate } = desk();
    const { page } = phone();
    void gate.requestAndWait(ask());
    const listed = gate.listRequestedOutputCards(page);
    expect(gate.filterCurrentRequestedOutputCards(page, listed)).toEqual(listed);
  });

  it.each(["desk", "page"] as const)("counts one answer when both places answer at the same moment, the %s first", async (first) => {
    const { gate, answer } = desk();
    const { page } = phone();
    const settled = vi.fn();
    const decided = gate.requestAndWait(ask({ onSettled: settled }));
    const card = shown(gate, page);
    if (first === "desk") {
      const late = gate.resolveWithFreshIdentity(card.handle, "allow-once", page);
      expect(answer("deny-once")).toMatchObject({ choice: "deny-once" });
      await expect(late).resolves.toBe("approval-already-resolved");
      await expect(decided).resolves.toMatchObject({ choice: "deny-once" });
      expect(gate.listRequestedOutputCards(page)).toEqual([{ requestId: card.requestId, resolvedBy: "desk" }]);
    } else {
      await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", page)).resolves.toBe("accepted");
      expect(answer("deny-once")).toBeNull();
      await expect(decided).resolves.toMatchObject({ choice: "allow-once" });
    }
    expect(settled).toHaveBeenCalledOnce();
  });

  it("refuses an answer after the pairing was withdrawn and leaves the card with the window", async () => {
    const { gate, answer } = desk();
    const { page, pairing } = phone();
    const decided = gate.requestAndWait(ask());
    const card = shown(gate, page);
    pairing.current = false;
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", page)).resolves.toBe("requested-output-card-unavailable");
    expect(gate.listRequestedOutputCards(page)).toEqual([]);
    expect(gate.pendingCount).toBe(1);
    answer("allow-once");
    await expect(decided).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("refuses an answer when the pairing is withdrawn while it is checked", async () => {
    const { gate } = desk();
    const { page, pairing } = phone();
    void gate.requestAndWait(ask());
    const card = shown(gate, page);
    const checking = { ...page, authority: { ...page.authority, refreshCurrent: async () => { pairing.current = false; return true; } } };
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", checking)).resolves.toBe("requested-output-card-unavailable");
    expect(gate.pendingCount).toBe(1);
  });

  it("shows nothing to a page that may only read or send messages, or that shows another conversation", async () => {
    const { gate } = desk();
    const { page } = phone();
    void gate.requestAndWait(ask());
    const { conversation: _none, ...sendsOnly } = page;
    expect(gate.listRequestedOutputCards({ ...sendsOnly, id: "sends-only" })).toEqual([]);
    expect(gate.listRequestedOutputCards(phone("another-chat", "other").page)).toEqual([]);
  });

  it("does not take a card of one page for another page's", async () => {
    const { gate } = desk();
    const first = phone();
    const second = phone(CHAT, "second-page");
    void gate.requestAndWait(ask());
    const card = shown(gate, first.page);
    shown(gate, second.page);
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", second.page)).resolves.toBe("requested-output-card-unavailable");
  });

  it("does not show a card that belongs to no conversation", async () => {
    const { gate } = desk();
    void gate.requestAndWait(ask({ sessionId: undefined }));
    expect(gate.listRequestedOutputCards(phone().page)).toEqual([]);
  });

  it("answers each start without isolation as the window does, and says that nothing isolates it", async () => {
    const { gate } = desk();
    const { page } = phone();
    const decided = gate.requestAndWait(ask(START));
    const card = shown(gate, page);
    expect(card.content).toMatchObject({ isolation: expect.stringContaining("This is not isolated"), choices: ["deny-once", "allow-once"] });
    expect(card.content.starts).toEqual([expect.objectContaining({
      id: "start-1", label: "Weather", choices: [{ choice: "yes", label: "Allow" }, { choice: "no", label: "Don't start" }],
    })]);
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", page, { "start-1": "yes" })).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject({ choice: "allow-once", extensionStartChoices: { "start-1": "yes" } });
  });

  it("refuses the starts from the page", async () => {
    const { gate } = desk();
    const { page } = phone();
    const decided = gate.requestAndWait(ask(START));
    await expect(gate.resolveWithFreshIdentity(shown(gate, page).handle, "deny-once", page)).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject({ choice: "deny-once" });
  });

  it("offers trust in a Windows program's definition as the window does, and takes it only where it is offered", async () => {
    const { gate } = desk();
    const { page } = phone();
    const decided = gate.requestAndWait(ask({ ...START, args: { isolation: "none", starts: [{
      id: "start-1", label: "Weather", kind: "mcp-stdio", cause: "no-backend",
      trustedWindows: { source: "a.json", command: "a.exe", argv: ["--all"], cwd: "C:\\work", reason: "mxc-base-container-unavailable" },
    }] } }));
    const card = shown(gate, page);
    expect(card.content.starts?.[0].choices.map(({ choice }) => choice)).toEqual(["yes", "trust-definition", "no"]);
    expect(card.content.starts?.[0].detail.join("\n")).toContain('a.exe "--all"');
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", page, { "start-1": "trust-definition" })).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject({ choice: "allow-once", extensionStartChoices: { "start-1": "trust-definition" } });
    const ordinary = gate.requestAndWait(ask(START));
    await expect(gate.resolveWithFreshIdentity(shown(gate, page).handle, "allow-once", page, { "start-1": "trust-definition" })).resolves.not.toBe("accepted");
    await expect(ordinary).resolves.toMatchObject({ choice: "deny-once" });
  });

  it("lets the page refuse what a server asks for during a turn, and allow it only at the computer", async () => {
    const { gate } = desk();
    const { page } = phone();
    const resolve = createElicitationResolverFactory({ approvalGate: gate })("files");
    const answered = runWithAgentObservationTurn({ sessionId: CHAT, turnId: "turn-1" }, () => resolve("q1", {
      method: "elicitation/create", mode: "form", message: "Your name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    }));
    await vi.waitFor(() => expect(gate.pendingCount).toBe(1));
    const card = shown(gate, page);
    expect(card.content).toMatchObject({ choices: ["deny-once"], allowAtComputer: true });
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-once", page)).resolves.toBe("requested-output-card-unavailable");
    await expect(gate.resolveWithFreshIdentity(card.handle, "deny-once", page)).resolves.toBe("accepted");
    await expect(answered).resolves.toEqual({ action: "decline" });
  });

  it("does not list a change of the mode, nor what another program or a pairing asks for outside a turn", async () => {
    const { gate } = desk();
    const { page } = phone();
    void applyPermissionModeCommand({ verb: "mode", mode: "auto", durable: true }, {
      permissionManager: { getMode: () => "default", setModePersist: vi.fn() }, approvalGate: gate,
    } as never);
    void buildSingleFlightAgentActionApprover(gate)?.({ toolName: "a2a-remote-pair", args: { peer: "another computer" }, reason: "Pair", trustOrigin: "user-keyboard" });
    await vi.waitFor(() => expect(gate.pendingCount).toBe(2));
    expect(gate.listRequestedOutputCards(page)).toEqual([]);
  });

  it.each([
    ["a new connection", { kind: "egress-host", toolName: "bash", source: "builtin", toolCategory: "network", egressHost: { host: "registry.example.com", port: 443, network: "public", scopes: ["once", "session", "always"] }, allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false }, ["allow-session", "deny-once", "allow-once"], { choice: "allow-once", egressScope: "session" }],
    ["a site", { toolName: "browser_navigate", source: "builtin", browserSite: "https://example.test:443", toolCategory: "network", args: { url: "https://example.test" }, forceExplicit: true, durableApprovalRecordAllowed: false, allowedChoices: ["allow-once", "deny-once"] }, ["allow-session", "deny-once"], { choice: "allow-once", browserSiteChoice: "this-site" }],
    ["the person's own tab", { toolName: "browser_click", source: "builtin", userOwnedSurface: "browser" }, ["allow-session", "deny-once", "allow-once"], { choice: "allow-once", userOwnedSurfaceChoice: "allow" }],
  ] as const)("answers %s for the conversation as the window does", async (_what, extra, choices, decision) => {
    const { gate } = desk();
    const { page } = phone();
    const decided = gate.requestAndWait(ask(extra as unknown as Partial<ApprovalRequestInput>));
    const card = shown(gate, page);
    expect(card.content.choices).toEqual(choices);
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-session", page)).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject(decision);
  });

  it("does not answer for the conversation where the window does not offer it", async () => {
    const { gate } = desk();
    const { page } = phone();
    void gate.requestAndWait(ask({ allowedChoices: ["allow-once", "deny-once"] }));
    const card = shown(gate, page);
    await expect(gate.resolveWithFreshIdentity(card.handle, "allow-session", page)).resolves.toBe("requested-output-card-unavailable");
    expect(gate.pendingCount).toBe(1);
  });
});

describe("a host without a window (--serve)", () => {
  it("refuses at once while nobody is at a page", async () => {
    await expect(serve().requestAndWait(ask())).resolves.toMatchObject({ choice: "deny-once" });
  });

  it("asks the person at the page that sent the turn, without an end of its own", async () => {
    vi.useFakeTimers();
    const gate = serve();
    const { page, in: bound } = phone();
    gate.listRequestedOutputCards(page);
    const decided = gate.requestAndWait(ask({ remoteControllerAuthority: bound(CHAT), remoteControllerOrigin: "tailnet-controller" }));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(gate.pendingCount).toBe(1);
    await expect(gate.resolveWithFreshIdentity(shown(gate, page).handle, "allow-once", page)).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject({ choice: "allow-once" });
  });

  it("closes the open card as refused when the paired session ends", async () => {
    vi.useFakeTimers();
    const gate = serve();
    const { page, pairing, in: bound } = phone();
    gate.listRequestedOutputCards(page);
    const decided = gate.requestAndWait(ask({ remoteControllerAuthority: bound(CHAT), remoteControllerOrigin: "tailnet-controller" }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(gate.pendingCount).toBe(1);
    pairing.current = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(gate.pendingCount).toBe(0);
    await expect(decided).resolves.toMatchObject({ choice: "deny-once" });
  });

  it("asks the person at the page for a start without isolation", async () => {
    const gate = serve();
    const { page } = phone();
    gate.listRequestedOutputCards(page);
    const decided = gate.requestAndWait(ask(START));
    await expect(gate.resolveWithFreshIdentity(shown(gate, page).handle, "allow-once", page, { "start-1": "yes" })).resolves.toBe("accepted");
    await expect(decided).resolves.toMatchObject({ choice: "allow-once", extensionStartChoices: { "start-1": "yes" } });
  });

  it("refuses at once what only the computer allows, for nobody is there", async () => {
    const gate = serve();
    gate.listRequestedOutputCards(phone().page);
    await expect(gate.requestAndWait(ask({ toolName: "write_file", source: "builtin", reasonDetail: { protectedEntry: "application-home" } as never }))).resolves.toMatchObject({ choice: "deny-once" });
  });

  it("knows at each question whether the sender is there", () => {
    const gate = serve();
    const { page, pairing, in: bound } = phone();
    const sender = bound(CHAT);
    expect(gate.hasRemoteToolApprovalRecipient(CHAT, sender)).toBe(false);
    gate.listRequestedOutputCards(page);
    expect(gate.hasRemoteToolApprovalRecipient(CHAT, sender)).toBe(true);
    expect(gate.hasRemoteToolApprovalRecipient(CHAT, phone(CHAT, "someone-else").in(CHAT))).toBe(false);
    expect(gate.hasRemoteToolApprovalRecipient(CHAT, undefined)).toBe(false);
    pairing.current = false;
    expect(gate.hasRemoteToolApprovalRecipient(CHAT, sender)).toBe(false);
  });
});
