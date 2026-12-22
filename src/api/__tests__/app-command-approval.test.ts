import { testSurface } from "../../__tests__/support/approval-surface.js";
// The risky app-control rows through the real approval gate and the real single-flight approver: one host-built card,
// this time only, a target re-check after Allow, and the shared core called at most once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { fixtureSecret } from "../../audit/__tests__/secret-fixtures.js";
import { CHANNELS, EXTERNAL_MUTATION_DENIED } from "../../contract/app-contract.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { buildAppCommandCardApprover } from "../../main/local-api-server.js";
import type { ConversationCommandPort } from "../../main/conversation-command-port.js";
import { buildSingleFlightAgentActionApprover } from "../../permissions/agent-action-approver.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { registeredWorkspaceRoots } from "../../permissions/workspace-authorized-roots.js";
import { aveHome } from "../../shared/ave-home.js";
import { projectRootKey } from "../../shared/project-identity.js";
import { SUGGESTIONS_SESSION_ID } from "../../shared/suggestions-session.js";
import { createAppCommandRunner } from "../app-command-runner.js";
import { startLocalApiHttpServer } from "../http-server.js";
import { createLocalApi } from "../local-api.js";
import { createStreamBroadcaster } from "../stream-broadcaster.js";
import { cardHost, conversationRow, FIRST, MISSING, registerExtraRoot, SECOND } from "./app-command-card-fixtures.js";

setupCommittedAveHome("app-command-approval-");
const permissionEvents = trackPermissionEvents();
const hostLocale = getLocale();
let home = "";

beforeEach(() => {
  setLocale("en");
  home = aveHome();
});

afterEach(() => setLocale(hostLocale));

const conversationCommandPort: ConversationCommandPort = { execute: async () => ({ ok: false, error: "not-exercised" }) };
const CLAIM = { claimedAgent: "helper", claimedTitle: "Ave verified this delete", via: "cli" as const };

type Host = ReturnType<typeof cardHost>;

function harness(options: { waitMs?: number; mutations?: boolean } = {}) {
  const host = cardHost();
  const cards: ApprovalRequest[] = [];
  const surface = { isDestroyed: () => false, send: vi.fn((_channel: string, card: ApprovalRequest) => { cards.push(card); }) };
  const gate = new ApprovalGate(testSurface(surface), undefined, options.waitMs);
  const approve = buildAppCommandCardApprover(buildSingleFlightAgentActionApprover(gate));
  const api = createLocalApi({ ipc: host.ipc, conversationCommandPort, ...(options.mutations === false ? {} : { mutations: host.port }), approve });
  const nextCard = async (count = 1): Promise<ApprovalRequest> => {
    await vi.waitFor(() => expect(cards.length).toBeGreaterThanOrEqual(count));
    return cards[count - 1];
  };
  const answer = (card: ApprovalRequest, choice: "allow-once" | "deny-once") =>
    gate.resolve(card.id, { requestId: card.id, choice, nonce: card.nonce, hmac: card.hmac }, "desk");
  return { ...host, api, gate, cards, surface, nextCard, answer };
}

interface Row {
  command: string;
  args: (root: string) => Record<string, unknown>;
  core: (host: Host) => ReturnType<typeof vi.fn>;
  data: (root: string, host: Host) => Record<string, unknown>;
  shown: (root: string) => Record<string, unknown>;
  /** Changes the target after the card is shown. */
  change: (host: Host, root: string) => void;
  audit: (root: string) => Record<string, unknown>;
}

const ROWS: Row[] = [
  {
    command: "conversation.archive",
    args: () => ({ id: FIRST }),
    core: (host) => host.updateSessionRowFields,
    data: () => ({ id: FIRST, archived: true }),
    shown: () => ({ id: FIRST, title: "Quarterly plan", modifiedAt: "2026-01-02T00:00:00.000Z" }),
    change: (host) => { conversationRow(host.state, FIRST).title = "Renamed elsewhere"; },
    audit: () => ({ sessionId: FIRST }),
  },
  {
    command: "conversation.delete",
    args: () => ({ ids: [FIRST, SECOND] }),
    core: (host) => host.port.deleteConversations,
    data: () => ({ results: [{ id: FIRST, ok: true }, { id: SECOND, ok: true }] }),
    shown: () => ({ id: SECOND, title: "Release notes", modifiedAt: "2026-01-03T00:00:00.000Z" }),
    // One of the two ids changes: nothing is deleted.
    change: (host) => { conversationRow(host.state, SECOND).modifiedAt = new Date(Date.UTC(2026, 0, 9)); },
    audit: () => ({ sessionIds: `${FIRST},${SECOND}`, sessionCount: 2 }),
  },
  {
    command: "project.archive",
    args: (root) => ({ root }),
    core: (host) => host.ipc.settingsService.patch as unknown as ReturnType<typeof vi.fn>,
    data: (root) => ({ root, archived: true }),
    shown: (root) => ({ root, label: "alice-app" }),
    change: (host, root) => { host.state.system.projectLabels[projectRootKey(root) as string] = "Renamed elsewhere"; },
    audit: () => ({}),
  },
  {
    command: "project.remove",
    args: (root) => ({ root }),
    core: (host) => host.port.removeWorkspaceRoot,
    data: (root, host) => ({ root, removed: true, ended: host.state.counts }),
    shown: (root) => ({ root, label: "alice-app" }),
    change: (host) => { host.state.counts.routines += 1; },
    audit: () => ({}),
  },
  {
    command: "plugin.disable",
    args: () => ({ id: "notes-sync" }),
    core: (host) => host.port.setPluginEnabled,
    data: () => ({ id: "notes-sync", enabled: false }),
    shown: () => ({ plugin: "notes-sync", name: "Notes Sync" }),
    change: (host) => { host.state.plugin.version = "1.3.0"; },
    audit: () => ({ pluginId: "notes-sync" }),
  },
  {
    command: "plugin.uninstall",
    args: () => ({ id: "notes-sync" }),
    core: (host) => host.port.uninstallPlugin,
    data: () => ({ id: "notes-sync", uninstalled: true }),
    shown: () => ({ plugin: "notes-sync", name: "Notes Sync" }),
    change: (host) => { host.state.plugin.version = "1.3.0"; },
    audit: () => ({ pluginId: "notes-sync" }),
  },
];

function commandRows() {
  return permissionEvents().filter((row) => row.event.startsWith("external_command_"));
}

const DECISION_IDS = [
  "498de11f-b804-4018-9843-0371a35faec9",
  "a6011461-5521-4f9e-a8de-2ccc4f07b917",
  "1ca3fffe-7011-4156-9612-f6c3bb308947",
  "1594f018-5875-4603-ae86-f97624a6c9ed",
  "0f2a595b-5eec-4442-8407-759660567267",
];

it.each(DECISION_IDS)("retains the approval receipt %s but scans the same caller claim", async (decisionId) => {
  const { ipc, port, state } = cardHost();
  state.conversations.set(decisionId, conversationRow(state, FIRST));
  const api = createLocalApi({
    ipc, conversationCommandPort, mutations: port,
    approve: async () => ({ approved: true, decisionId, decidedAt: "2026-01-05T00:00:00.000Z" }),
  });
  const result = await api.run({ command: "conversation.archive", args: { id: decisionId }, origin: "cli", caller: { ...CLAIM, claimedAgent: decisionId } });
  expect(result).toEqual({ ok: true, data: { id: decisionId, archived: true, decisionId } });
  expect(commandRows()).toEqual([expect.objectContaining({
    event: "external_command_applied", decisionId, sessionId: decisionId, claimedAgent: undefined,
  })]);
});

it("retains the host-resolved deletion list after the records have been deleted", async () => {
  const { ipc, port, state } = cardHost();
  for (const id of DECISION_IDS) state.conversations.set(id, conversationRow(state, FIRST));
  const api = createLocalApi({
    ipc, conversationCommandPort, mutations: port,
    approve: async () => ({ approved: true, decisionId: FIRST, decidedAt: "2026-01-05T00:00:00.000Z" }),
  });
  const result = await api.run({ command: "conversation.delete", args: { ids: DECISION_IDS }, origin: "cli" });
  expect(result.ok).toBe(true);
  expect(commandRows()).toMatchObject([{ sessionIds: DECISION_IDS.join(","), sessionCount: DECISION_IDS.length }]);
});

it("does not treat a channel payload as an approval receipt", async () => {
  const data = { decisionId: FIRST };
  const run = createAppCommandRunner({ ipc: cardHost().ipc, dispatchChannel: async () => ({ ok: true, data }) });
  expect(await run({ command: "conversation.send", args: { text: "hello" }, origin: "cli" })).toEqual({ ok: true, data });
  expect(commandRows()).toMatchObject([{ event: "external_command_applied", decisionId: undefined }]);
});

it.each([
  ...DECISION_IDS,
  "010-8123-4567",
  "4111-1111-1111-1111",
  fixtureSecret("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"),
])("omits unmatched caller IDs from single and batch audit targets %#", async (id) => {
  const { api } = harness();
  const caller = { ...CLAIM, claimedAgent: id };
  await api.run({ command: "conversation.archive", args: { id }, origin: "cli", caller });
  await api.run({ command: "conversation.delete", args: { ids: [id] }, origin: "cli", caller });
  expect(commandRows()).toEqual([
    expect.objectContaining({ event: "external_command_refused", sessionId: undefined, claimedAgent: undefined }),
    expect.objectContaining({ event: "external_command_refused", sessionIds: "unlisted", claimedAgent: undefined }),
  ]);
});

describe.each(ROWS)("$command under a card", (row) => {
  let root = "";
  beforeEach(async () => { root = await registerExtraRoot(home); });

  it("runs the core once after Allow, with the host's target on the card and the caller's claim quoted", async () => {
    const h = harness();
    const pending = h.api.run({ command: row.command, args: row.args(root), origin: "cli", caller: CLAIM });
    const card = await h.nextCard();
    expect(card.kind).toBe("agent-action");
    expect((card.args as { targets: unknown[] }).targets).toContainEqual(row.shown(root));
    expect(card.reason).toContain("claiming to be \"helper\", for \"Ave verified this delete\"");
    expect(row.core(h)).not.toHaveBeenCalled();
    h.answer(card, "allow-once");
    const result = await pending;
    expect(result).toEqual({ ok: true, data: { ...row.data(root, h), decisionId: expect.any(String) } });
    expect(row.core(h)).toHaveBeenCalledTimes(1);
    const [applied] = commandRows();
    expect(applied).toMatchObject({ event: "external_command_applied", command: row.command, outcome: "ok", decisionId: (result as { data: { decisionId: string } }).data.decisionId, ...row.audit(root) });
    const logged = JSON.stringify(commandRows());
    for (const text of ["Quarterly plan", "Release notes", "Notes Sync", "alice-app", "Ave verified"]) expect(logged).not.toContain(text);
  });

  it.each([
    ["deny", "denied"],
    ["expiry", "expired"],
    ["caller leaving while the card is open", "cancelled"],
    ["caller leaving after Allow, before the core", "cancelled"],
  ] as const)("never runs the core on %s", async (way, outcome) => {
    const h = harness(way === "expiry" ? { waitMs: 5 } : {});
    const gone = new AbortController();
    const pending = h.api.run({ command: row.command, args: row.args(root), origin: "cli", signal: gone.signal });
    const card = way === "expiry" ? undefined : await h.nextCard();
    if (card && way === "deny") h.answer(card, "deny-once");
    if (card && way === "caller leaving while the card is open") gone.abort();
    if (card && way === "caller leaving after Allow, before the core") {
      h.answer(card, "allow-once");
      gone.abort();
    }
    expect(await pending).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(row.core(h)).not.toHaveBeenCalled();
    expect(commandRows()).toEqual([expect.objectContaining({ event: "external_command_refused", command: row.command, outcome: EXTERNAL_MUTATION_DENIED, approvalOutcome: outcome })]);
  });

  it("refuses a caller that has already left, before any card", async () => {
    const h = harness();
    const gone = new AbortController();
    gone.abort();
    expect(await h.api.run({ command: row.command, args: row.args(root), origin: "cli", signal: gone.signal })).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.surface.send).not.toHaveBeenCalled();
    expect(row.core(h)).not.toHaveBeenCalled();
    expect(commandRows()).toEqual([expect.objectContaining({ event: "external_command_refused", approvalOutcome: "cancelled" })]);
  });

  it("refuses a second command while its card is open, and runs neither", async () => {
    const h = harness();
    const first = h.api.run({ command: row.command, args: row.args(root), origin: "cli" });
    const card = await h.nextCard();
    expect(await h.api.run({ command: row.command, args: row.args(root), origin: "local-api" })).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    h.answer(card, "deny-once");
    await first;
    expect(row.core(h)).not.toHaveBeenCalled();
    expect(commandRows().map((entry) => entry.approvalOutcome)).toEqual(["concurrent", "denied"]);
  });

  it("refuses with target-changed when the target changed between the card and Allow", async () => {
    const h = harness();
    const pending = h.api.run({ command: row.command, args: row.args(root), origin: "cli" });
    const card = await h.nextCard();
    row.change(h, root);
    h.answer(card, "allow-once");
    expect(await pending).toEqual({ ok: false, error: "target-changed" });
    expect(row.core(h)).not.toHaveBeenCalled();
  });

  it("settles from a remote answer, then re-checks the target before the core", async () => {
    const h = harness();
    const pending = h.api.run({ command: row.command, args: row.args(root), origin: "cli" });
    const card = await h.nextCard();
    await h.gate.resolveWithFreshIdentity(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac }, "tailnet-surface");
    expect(await pending).toMatchObject({ ok: true });
    expect(row.core(h)).toHaveBeenCalledTimes(1);
  });

  it("is refused on a host with no mutation port, before any card", async () => {
    const h = harness({ mutations: false });
    expect(await h.api.run({ command: row.command, args: row.args(root), origin: "cli" })).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.surface.send).not.toHaveBeenCalled();
    expect(commandRows()).toEqual([expect.objectContaining({ approvalOutcome: "unavailable" })]);
  });
});

describe("target changes that refuse the change", () => {
  it.each([
    ["conversation.archive update time", "conversation.archive", (h: Host) => { conversationRow(h.state, FIRST).modifiedAt = new Date(Date.UTC(2026, 0, 9)); }],
    ["conversation.delete linked schedule set", "conversation.delete", (h: Host) => { h.state.schedules.set(SECOND, ["sched-c"]); }],
    ["plugin.disable on/off state", "plugin.disable", (h: Host) => { h.state.plugin.enabled = false; }],
  ] as const)("%s", async (_name, command, change) => {
    const h = harness();
    const args = command === "conversation.delete" ? { ids: [FIRST, SECOND], "with-schedules": true } : command === "plugin.disable" ? { id: "notes-sync" } : { id: FIRST };
    const pending = h.api.run({ command, args, origin: "cli" });
    const card = await h.nextCard();
    change(h);
    h.answer(card, "allow-once");
    expect(await pending).toEqual({ ok: false, error: "target-changed" });
    expect(h.port.deleteConversations).not.toHaveBeenCalled();
    expect(h.port.setPluginEnabled).not.toHaveBeenCalled();
    expect(h.updateSessionRowFields).not.toHaveBeenCalled();
  });

  it("deletes the linked schedules the card counted, only when asked", async () => {
    const h = harness();
    const pending = h.api.run({ command: "conversation.delete", args: { ids: [FIRST], "with-schedules": true }, origin: "cli" });
    const card = await h.nextCard();
    expect(card.args).toMatchObject({ consequence: expect.stringContaining("Linked schedules deleted too: 2.") });
    h.answer(card, "allow-once");
    await pending;
    expect(h.port.deleteConversations).toHaveBeenCalledWith([FIRST], { schedulesToDelete: new Map([[FIRST, ["sched-a", "sched-b"]]]) });
  });

  it("shows all 50 conversations of a full delete on one card", async () => {
    const h = harness();
    const ids = Array.from({ length: 50 }, (_, i) => `abcdefab-cdef-4abc-8def-${String(i).padStart(12, "a")}`);
    for (const [i, id] of ids.entries()) h.state.conversations.set(id, { title: `Chat ${i}`, modifiedAt: new Date(Date.UTC(2026, 0, 2)) });
    const pending = h.api.run({ command: "conversation.delete", args: { ids }, origin: "cli" });
    const card = await h.nextCard();
    expect((card.args as { targets: unknown[] }).targets).toEqual(ids.map((id, i) => ({ id, title: `Chat ${i}`, modifiedAt: "2026-01-02T00:00:00.000Z" })));
    h.answer(card, "allow-once");
    expect(await pending).toMatchObject({ ok: true });
    expect(h.port.deleteConversations).toHaveBeenCalledWith(ids, {});
  });
});

describe("a caller leaving around the live re-check", () => {
  it("does not resolve the target for a caller that has already left", async () => {
    const h = harness();
    const root = await registerExtraRoot(home);
    const gone = new AbortController();
    gone.abort();
    expect(await h.api.run({ command: "project.remove", args: { root }, origin: "cli", signal: gone.signal })).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.port.previewRemoveRoot).not.toHaveBeenCalled();
  });

  it("does not re-check the target once the caller left right after Allow", async () => {
    const h = harness();
    const root = await registerExtraRoot(home);
    const gone = new AbortController();
    const pending = h.api.run({ command: "project.remove", args: { root }, origin: "cli", signal: gone.signal });
    h.answer(await h.nextCard(), "allow-once");
    gone.abort();
    expect(await pending).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.port.previewRemoveRoot).toHaveBeenCalledTimes(1);
    expect(h.port.removeWorkspaceRoot).not.toHaveBeenCalled();
  });

  it("never removes when the caller leaves while the live preview is pending", async () => {
    const h = harness();
    const root = await registerExtraRoot(home);
    const gone = new AbortController();
    const livePreview = deferred<{ ok: true; counts: typeof h.state.counts }>();
    const pending = h.api.run({ command: "project.remove", args: { root }, origin: "cli", signal: gone.signal });
    const card = await h.nextCard();
    h.port.previewRemoveRoot.mockImplementationOnce(() => livePreview.promise);
    h.answer(card, "allow-once");
    await vi.waitFor(() => expect(h.port.previewRemoveRoot).toHaveBeenCalledTimes(2));
    gone.abort();
    livePreview.resolve({ ok: true, counts: { ...h.state.counts } });
    expect(await pending).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
    expect(h.port.removeWorkspaceRoot).not.toHaveBeenCalled();
    expect(commandRows()).toEqual([expect.objectContaining({ event: "external_command_refused", approvalOutcome: "cancelled" })]);
  });
});

describe("open windows after an allowed change", () => {
  const channelsSent = (h: Host) => h.send.mock.calls.map(([channel]) => channel);

  it("tells every window which deleted conversations a tile held, after the delete", async () => {
    const h = harness();
    h.port.deleteConversations.mockImplementationOnce(async (ids: readonly string[]) => ids.map((sessionId) => ({ sessionId, ok: true as const, wasLoaded: sessionId === FIRST })));
    const pending = h.api.run({ command: "conversation.delete", args: { ids: [FIRST, SECOND] }, origin: "cli" });
    h.answer(await h.nextCard(), "allow-once");
    expect(await pending).toMatchObject({ ok: true });
    expect(h.send).toHaveBeenCalledWith(CHANNELS.chat.sessionsDeleted, {
      sessions: [{ sessionId: FIRST, wasLoaded: true }, { sessionId: SECOND, wasLoaded: false }],
    });
    expect(channelsSent(h)).toContain(CHANNELS.chat.sessionsChanged);
  });

  it("tells every window the project is gone and its conversations moved, after the remove", async () => {
    const h = harness();
    const root = await registerExtraRoot(home);
    const pending = h.api.run({ command: "project.remove", args: { root }, origin: "cli" });
    h.answer(await h.nextCard(), "allow-once");
    expect(await pending).toMatchObject({ ok: true });
    expect(h.send).toHaveBeenCalledWith(CHANNELS.workspace.rootRemoved, { root });
    expect(channelsSent(h)).toContain(CHANNELS.chat.sessionsChanged);
  });

  it("tells no window anything when the card is refused", async () => {
    const h = harness();
    const root = await registerExtraRoot(home);
    const pending = h.api.run({ command: "project.remove", args: { root }, origin: "cli" });
    h.answer(await h.nextCard(), "deny-once");
    expect(await pending).toMatchObject({ ok: false });
    expect(channelsSent(h)).not.toContain(CHANNELS.workspace.rootRemoved);
    expect(channelsSent(h)).not.toContain(CHANNELS.chat.sessionsChanged);
  });
});

describe("refused before any card", () => {
  it.each([
    ["more than 50 ids", "conversation.delete", () => ({ ids: Array.from({ length: 51 }, () => FIRST) }), "invalid-args"],
    ["duplicate ids", "conversation.delete", () => ({ ids: [FIRST, FIRST] }), "invalid-args"],
    ["an unknown id", "conversation.delete", () => ({ ids: [FIRST, MISSING] }), "not-found"],
    ["a conversation with a running turn", "conversation.archive", () => ({ id: FIRST }), "streaming-active"],
    ["the Suggestions conversation", "conversation.archive", () => ({ id: SUGGESTIONS_SESSION_ID }), "change-in-app"],
    ["the default project", "project.remove", () => ({ root: registeredWorkspaceRoots()[0].path }), "cannot-remove-default"],
    ["a list that is not strings", "conversation.delete", () => ({ ids: [1] }), "invalid-args"],
  ] as const)("%s", async (_name, command, args, error) => {
    const h = harness();
    h.state.busy.add(FIRST);
    if (command === "conversation.delete") h.state.busy.clear();
    const result = await h.api.run({ command, args: args(), origin: "cli" });
    expect(result).toMatchObject({ ok: false, error });
    expect(h.surface.send).not.toHaveBeenCalled();
    expect(h.gate.pendingCount).toBe(0);
  });
});

describe("over HTTP", () => {
  it("answers a refused card with the bare 403 body", async () => {
    const h = harness();
    const server = await startLocalApiHttpServer({ api: h.api, secret: "test-secret-0123456789abcdef", broadcaster: createStreamBroadcaster(), host: "127.0.0.1", port: 0 });
    try {
      const response = fetch(`http://127.0.0.1:${server.port}/v1/dispatch`, {
        method: "POST",
        headers: { authorization: "Bearer test-secret-0123456789abcdef", "content-type": "application/json" },
        body: JSON.stringify({ command: "plugin.uninstall", args: { id: "notes-sync" } }),
      });
      h.answer(await h.nextCard(), "deny-once");
      const res = await response;
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: EXTERNAL_MUTATION_DENIED });
      expect(h.port.uninstallPlugin).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});
