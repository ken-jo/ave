import { testSurface } from "../../__tests__/support/approval-surface.js";
// The risky app-control cards through the real gate, the real single-flight approver and the Tailnet owner page's
// listing and answer path: only the host's own app-control card is offered, the page's answer runs the core at most
// once, and the target re-check still runs after a remote Allow.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { EXTERNAL_MUTATION_DENIED } from "../../contract/app-contract.js";
import { setLocale } from "../../i18n/index.js";
import { buildAppCommandCardApprover } from "../../main/local-api-server.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import { buildSingleFlightAgentActionApprover } from "../../permissions/agent-action-approver.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import type { RequestedOutputPage } from "../../permissions/requested-output-approval.js";
import type { RequestedOutputCardView } from "../../shared/requested-output-card.js";
import { createLocalApi } from "../local-api.js";
import { cardHost, conversationRow, FIRST } from "./app-command-card-fixtures.js";

setupCommittedAveHome("app-command-remote-cards-");
const permissionEvents = trackPermissionEvents();
beforeEach(() => setLocale("en"));

const conversationCommandPort: ConversationCommandPort = { execute: async () => ({ ok: false, error: "not-exercised" }) };

function singleFlight(gate: ApprovalGate) {
  const approve = buildSingleFlightAgentActionApprover(gate);
  if (!approve) throw new Error("Expected an approver");
  return approve;
}

function harness(options: { waitMs?: number; desktop?: boolean } = {}) {
  const host = cardHost();
  const cards: ApprovalRequest[] = [];
  const surface = { isDestroyed: () => false, send: vi.fn((_channel: string, card: ApprovalRequest) => { if (typeof card?.hmac === "string" && typeof card.toolName === "string") cards.push(card); }) };
  const gate = new ApprovalGate(options.desktop === false ? (() => null) as never : testSurface(surface), undefined, options.waitMs);
  const agentAction = singleFlight(gate);
  const api = createLocalApi({ ipc: host.ipc, conversationCommandPort, mutations: host.port, approve: buildAppCommandCardApprover(agentAction) });
  const nextCard = async (): Promise<ApprovalRequest> => {
    await vi.waitFor(() => expect(cards.length).toBeGreaterThan(0));
    return cards[0];
  };
  const desk = (card: ApprovalRequest, choice: "allow-once" | "deny-once") =>
    gate.resolve(card.id, { requestId: card.id, choice, nonce: card.nonce, hmac: card.hmac }, "desk");
  return { ...host, gate, api, agentAction, cards, nextCard, desk };
}

function ownerPage(refresh: () => Promise<boolean> = async () => true): RequestedOutputPage {
  return { id: "owner-page", login: "alice@example.com", authority: { isCurrent: () => true, refreshCurrent: refresh }, canViewProject: (root) => root === undefined };
}

function offered(cards: readonly RequestedOutputCardView[]) {
  const card = cards.find((view) => "handle" in view);
  if (!card || !("handle" in card)) throw new Error("Expected an offered card");
  return card;
}

const deleteFirst = { command: "conversation.delete", args: { ids: [FIRST] }, origin: "cli" as const, caller: { claimedAgent: "<b>helper</b>", via: "cli" as const } };

describe("app-control cards on the Tailnet owner page", () => {
  it("lists the host's app-control card with its masked text, and no other agent-action card", async () => {
    const h = harness();
    const page = ownerPage();
    const other = h.agentAction({ toolName: "ave:permissions:set-mode", args: { mode: "auto" }, reason: "Change the mode", trustOrigin: "cli" });
    const forged = singleFlight(h.gate)({
      toolName: "conversation.delete", args: {}, reason: "Forged", trustOrigin: "cli", appControlCard: { appControlCard: true } as never,
    });
    await vi.waitFor(() => expect(h.cards).toHaveLength(2));
    expect(h.gate.listRequestedOutputCards(page)).toEqual([]);
    for (const card of h.cards) h.desk(card, "deny-once");
    await Promise.all([other, forged]);

    const pending = h.api.run(deleteFirst);
    await vi.waitFor(() => expect(h.cards).toHaveLength(3));
    const card = h.cards[2];
    const view = offered(h.gate.listRequestedOutputCards(page));
    expect(view.requestId).toBe(card.id);
    expect(view.content).toEqual({ kind: "app-control", toolName: "conversation.delete", reason: card.reason, argsText: expect.stringContaining("Quarterly plan") });
    expect(h.gate.filterCurrentRequestedOutputCards(page, [view])).toEqual([view]);
    h.desk(card, "deny-once");
    await pending;
  });

  it("runs the core once after the page's Allow and shows the page as the answer place", async () => {
    const h = harness();
    const page = ownerPage();
    const pending = h.api.run(deleteFirst);
    await h.nextCard();
    const view = offered(h.gate.listRequestedOutputCards(page));
    await expect(h.gate.resolveWithFreshIdentity(view.handle, "allow-once", page)).resolves.toBe("accepted");
    expect(await pending).toMatchObject({ ok: true });
    expect(h.port.deleteConversations).toHaveBeenCalledTimes(1);
    expect(h.gate.listRequestedOutputCards(page)).toEqual([{ requestId: view.requestId, resolvedBy: "tailnet-surface" }]);
  });

  it.each(["deny", "expiry", "caller leaving"] as const)("never runs the core on the page's %s", async (way) => {
    const h = harness(way === "expiry" ? { waitMs: 1_500 } : {});
    const page = ownerPage();
    const gone = new AbortController();
    const pending = h.api.run({ ...deleteFirst, signal: gone.signal });
    await h.nextCard();
    const view = offered(h.gate.listRequestedOutputCards(page));
    if (way === "deny") await expect(h.gate.resolveWithFreshIdentity(view.handle, "deny-once", page)).resolves.toBe("accepted");
    if (way === "caller leaving") gone.abort();
    expect(await pending).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    if (way !== "deny") await expect(h.gate.resolveWithFreshIdentity(view.handle, "allow-once", page)).resolves.not.toBe("accepted");
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
  });

  it("shows a card answered on the desktop as answered there", async () => {
    const h = harness();
    const page = ownerPage();
    const pending = h.api.run(deleteFirst);
    const card = await h.nextCard();
    const view = offered(h.gate.listRequestedOutputCards(page));
    h.desk(card, "deny-once");
    await pending;
    expect(h.gate.listRequestedOutputCards(page)).toEqual([{ requestId: view.requestId, resolvedBy: "desk" }]);
    await expect(h.gate.resolveWithFreshIdentity(view.handle, "allow-once", page)).resolves.toBe("approval-already-resolved");
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
  });

  it("refuses a page Allow whose target changed after the card, and never runs the core", async () => {
    const h = harness();
    const page = ownerPage();
    const pending = h.api.run(deleteFirst);
    await h.nextCard();
    const view = offered(h.gate.listRequestedOutputCards(page));
    conversationRow(h.state, FIRST).title = "Renamed elsewhere";
    await expect(h.gate.resolveWithFreshIdentity(view.handle, "allow-once", page)).resolves.toBe("accepted");
    expect(await pending).toMatchObject({ ok: false });
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
  });

  it("refuses the page's answer when the card settles while the page's identity is refreshed", async () => {
    const h = harness();
    const refreshing = deferred<void>();
    const release = deferred<boolean>();
    const page = ownerPage(async () => { refreshing.resolve(); return release.promise; });
    const pending = h.api.run(deleteFirst);
    const card = await h.nextCard();
    const view = offered(h.gate.listRequestedOutputCards(page));
    const answer = h.gate.resolveWithFreshIdentity(view.handle, "allow-once", page);
    await refreshing.promise;
    h.desk(card, "deny-once");
    release.resolve(true);
    await expect(answer).resolves.toBe("approval-already-resolved");
    expect(await pending).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
  });

  it("denies the card and logs the mismatch when a desktop answer fails its integrity check, as for any other card", async () => {
    const h = harness();
    const pending = h.api.run(deleteFirst);
    const card = await h.nextCard();
    h.gate.resolve(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: "0".repeat(64) }, "desk");
    expect(await pending).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(permissionEvents()).toContainEqual(expect.objectContaining({ event: "approval_nonce_mismatch", choice: "allow-once" }));
    expect(h.gate.pendingCount).toBe(0);
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
  });

  it("still denies the card when no desktop window can show it, and offers nothing to the page", async () => {
    const h = harness({ desktop: false });
    const page = ownerPage();
    expect(h.gate.listRequestedOutputCards(page)).toEqual([]);
    expect(await h.api.run(deleteFirst)).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.gate.listRequestedOutputCards(page).filter((view) => "handle" in view)).toEqual([]);
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
  });
});
