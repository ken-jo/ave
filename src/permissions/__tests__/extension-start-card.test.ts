// The shared extension-start card on the approval dock: the request the gate accepts, the answers it honours (one yes or no for
// exactly each start the card listed) and what reaches the starts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";

import { FIXTURE_START_IDENTITY as ID } from "../../__tests__/support/approved-extension-start.js";
import { sentApprovalCards } from "../../__tests__/test-helpers.js";
import { maskSensitiveData } from "../../shared/dlp.js";
import { extensionStartApprovalRows, type ExtensionStartChoice } from "../../shared/permissions-events.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ApprovalGate, isHostApprovalRejectedDecision, type ApprovalRequest, type ApprovalRequestInput } from "../approval-gate.js";
import { createExtensionStartDeclineStore } from "../extension-start-declines.js";
import { createExtensionStartAsker } from "../extension-start-asker.js";
import {
  __resetExtensionStartsForTest, deferExtensionStart, listPendingExtensionStarts, presentExtensionStartConsent, setExtensionStartAsker,
  settlePendingExtensionStarts, takeExtensionStartGrant, type PendingExtensionStart,
} from "../extension-start-consent.js";

const SESSION = { sessionId: "session-1", attended: true };
const KEYS = ["plugin-child:a", "mcp-stdio:b", "plugin-child:c"];

function makeGate() {
  const wc = { send: vi.fn(), isDestroyed: vi.fn(() => false) };
  const capture = collectPermissionEvents();
  logCaptures.push(capture);
  const gate = new ApprovalGate(wc as never, undefined, 5_000);
  const audit = () => capture.events;
  return { wc, gate, audit };
}

async function cardSent(wc: ReturnType<typeof makeGate>["wc"], count = 1): Promise<ApprovalRequest> {
  await vi.waitFor(() => expect(sentApprovalCards(wc).length).toBe(count));
  const card = sentApprovalCards<ApprovalRequest>(wc).at(-1);
  if (card === undefined) throw new Error("no approval card was sent");
  return card;
}

/** Waiting starts whose retry is the spawn: it presents the consent parked for it and records whether the gate let it through. */
function waitingStarts(keys: readonly string[] = KEYS, identity = ID, persistDeclines = false) {
  const notify = vi.fn();
  const spawned: string[] = [];
  const { wc, gate, audit } = makeGate();
  setExtensionStartAsker(createExtensionStartAsker({ approvalGate: gate, reason: (starts) => starts.map((start) => start.label).join(", "), notify,
    ...(persistDeclines ? { declinedStarts: createExtensionStartDeclineStore() } : {}),
  }));
  for (const key of keys) {
    const start: PendingExtensionStart = { key, identity, kind: "plugin-child", label: key, cause: "no-backend", retry: async () => {
      if (presentExtensionStartConsent({ key, identity, authority: takeExtensionStartGrant(key), spend: true })) spawned.push(key);
    } };
    deferExtensionStart(start);
  }
  return { wc, gate, audit, notify, spawned };
}

const rowsOf = (card: ApprovalRequest) => extensionStartApprovalRows(card.args) ?? [];
const answers = (card: ApprovalRequest, choices: readonly ExtensionStartChoice[]): Record<string, ExtensionStartChoice> =>
  Object.fromEntries(rowsOf(card).map((row, index) => [row.id, choices[index] ?? "no"]));

const logCaptures: ReturnType<typeof collectPermissionEvents>[] = [];
afterEach(() => {
  for (const capture of logCaptures.splice(0).reverse()) capture.restore();
  __resetExtensionStartsForTest();
});

describe("the shared extension-start card", () => {
  it("only accepts the live desktop owner's explicit trust answer for a trusted Windows row", async () => {
    const { wc, gate, audit } = makeGate();
    const asker = createExtensionStartAsker({ approvalGate: gate, reason: () => "Windows extension start", notify: vi.fn() });
    const reply = asker.ask([{
      key: "mcp-stdio:local", identity: ID, kind: "mcp-stdio", label: "Local server", cause: "no-backend",
      trustedWindows: { source: "Configured server", command: "C:\\Tools\\server.exe", cwd: "D:\\Work",
        reason: "mxc-base-container-unavailable", argv: ["[redacted]"] },
    }], SESSION);
    const card = await cardSent(wc);
    expect(rowsOf(card)[0]?.trustedWindows).toMatchObject({ reason: "mxc-base-container-unavailable", argv: ["[redacted]"] });
    const response = { requestId: card.id, choice: "allow-once" as const, extensionStartChoices: answers(card, ["trust-definition"]),
      nonce: card.nonce, hmac: card.hmac };
    expect(gate.resolve(card.id, response)).toBeNull();
    expect(gate.resolveFromDesktopRenderer(card.id, response, { ...wc } as never)).toBeNull();
    expect(gate.resolveFromDesktopRenderer(card.id, { ...response, extensionStartChoices: undefined }, wc as never)).toBeNull();
    expect(gate.resolveFromDesktopRenderer(card.id, response, wc as never)).not.toBeNull();
    expect(await reply).toEqual(new Map([["mcp-stdio:local", "trust-definition"]]));
    expect(gate.resolveFromDesktopRenderer(card.id, response, wc as never)).toBeNull();
    expect(JSON.stringify(audit())).not.toContain("server.exe");
  });

  it("keeps a declined extension unstarted after reboot and asks for a changed identity", async () => {
    const home = await mkdtemp(join(tmpdir(), "ave-extension-decline-"));
    vi.stubEnv("AVE_HOME", home);
    const key = "plugin-child:boot-decline";
    const respondNo = (boot: ReturnType<typeof waitingStarts>, card: ApprovalRequest) => boot.gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "deny-once", extensionStartChoices: answers(card, ["no"]), nonce: card.nonce, hmac: card.hmac,
    }, boot.wc as never);
    try {
      const first = waitingStarts([key], ID, true);
      const settling = settlePendingExtensionStarts(SESSION);
      expect(respondNo(first, await cardSent(first.wc))).not.toBeNull();
      await settling;
      expect(first.spawned).toEqual([]);
      __resetExtensionStartsForTest();

      const second = waitingStarts([key], ID, true);
      const retry = settlePendingExtensionStarts(SESSION);
      await Promise.resolve();
      const repeatedCards = sentApprovalCards<ApprovalRequest>(second.wc);
      for (const card of repeatedCards) respondNo(second, card);
      await retry;
      expect(sentApprovalCards(second.wc)).toHaveLength(0);
      expect(second.spawned).toEqual([]);
      expect(takeExtensionStartGrant(key)).toBeUndefined();

      __resetExtensionStartsForTest();
      const changed = waitingStarts([key], "changed-content-hash", true);
      const settlingChanged = settlePendingExtensionStarts(SESSION);
      expect(respondNo(changed, await cardSent(changed.wc))).not.toBeNull();
      await settlingChanged;
    } finally {
      vi.unstubAllEnvs();
      await cleanupTmpDir(home);
    }
  });

  it("refuses an unreadable decline file and asks after repair in the same process", async () => {
    const home = await mkdtemp(join(tmpdir(), "ave-extension-decline-repair-"));
    vi.stubEnv("AVE_HOME", home);
    try {
      const permissions = join(home, "permissions");
      await mkdir(permissions, { mode: 0o700 });
      const filePath = join(permissions, "extension-start-declines.json");
      await writeFile(filePath, "{", { mode: 0o600 });
      const { wc, gate, notify, spawned } = waitingStarts(KEYS.slice(0, 1), ID, true);
      await settlePendingExtensionStarts(SESSION);
      expect(sentApprovalCards(wc)).toHaveLength(0);
      expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: KEYS[0] }), "decline-store-unavailable");
      expect(spawned).toEqual([]);

      await writeFile(filePath, "[]");
      const settling = settlePendingExtensionStarts(SESSION);
      const card = await cardSent(wc);
      gate.resolveFromDesktopRenderer(card.id, {
        requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac,
      }, wc as never);
      await settling;
      expect(spawned).toEqual([KEYS[0]]);
    } finally {
      vi.unstubAllEnvs();
      await cleanupTmpDir(home);
    }
  });

  it("shows three waiting starts as one card and starts exactly the two answered yes", async () => {
    const { wc, gate, spawned, notify } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    expect(card).toMatchObject({ kind: "extension-start", toolName: "extension_start", sessionId: "session-1", requireExplicit: true, allowedChoices: ["allow-once", "deny-once"] });
    expect(rowsOf(card).map((row) => row.label)).toEqual(KEYS);
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", extensionStartChoices: answers(card, ["yes", "no", "yes"]), nonce: card.nonce, hmac: card.hmac,
    }, wc as never);
    await settling;
    expect(sentApprovalCards(wc)).toHaveLength(1);
    expect(spawned).toEqual(["plugin-child:a", "plugin-child:c"]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "mcp-stdio:b" }), "declined");
    expect(listPendingExtensionStarts()).toMatchObject([{ key: "mcp-stdio:b", state: "declined" }]);
  });

  it.each([
    ["an allow that names no start", () => undefined],
    ["answers for only some of the starts", (card: ApprovalRequest) => Object.fromEntries(Object.entries(answers(card, ["yes", "yes", "yes"])).slice(0, 2))],
    ["an answer for a start the card did not list", (card: ApprovalRequest) => ({ ...answers(card, ["yes", "yes", "yes"]), "plugin-child:zz": "yes" as const })],
    ["answers under other ids", () => ({ a: "yes" as const, b: "yes" as const, c: "yes" as const })],
    ["an allow whose answers are all no", (card: ApprovalRequest) => answers(card, ["no", "no", "no"])],
    ["an answer that is neither yes nor no", (card: ApprovalRequest) => ({ ...answers(card, ["yes", "yes", "yes"]), [rowsOf(card)[0]?.id ?? ""]: "always" as never })],
  ])("starts nothing on %s", async (_name, choices) => {
    const { wc, gate, spawned, audit } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    const extensionStartChoices = choices(card);
    const decision = gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", ...(extensionStartChoices === undefined ? {} : { extensionStartChoices }), nonce: card.nonce, hmac: card.hmac,
    }, wc as never);
    expect(decision).toMatchObject({ choice: "deny-once" });
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    await settling;
    expect(spawned).toEqual([]);
    for (const key of KEYS) expect(takeExtensionStartGrant(key)).toBeUndefined();
    // Nobody answered: every start still waits for a person.
    expect(listPendingExtensionStarts().map((entry) => entry.state)).toEqual(["pending", "pending", "pending"]);
    expect(audit().some((row) => row.event === "approval_extension_start_answers_rejected" && row.requestId === card.id)).toBe(true);
  });

  it("refuses a deny whose answers hold a yes", async () => {
    const { wc, gate, spawned } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    const decision = gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "deny-once", extensionStartChoices: answers(card, ["yes", "no", "no"]), nonce: card.nonce, hmac: card.hmac,
    }, wc as never);
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    await settling;
    expect(spawned).toEqual([]);
  });

  it("reads a dismissed card as a no for each start", async () => {
    const { wc, gate, spawned, notify } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "deny-once", nonce: card.nonce, hmac: card.hmac }, wc as never);
    await settling;
    expect(spawned).toEqual([]);
    expect(notify.mock.calls.map(([start, why]) => [start.key, why])).toEqual(KEYS.map((key) => [key, "declined"]));
  });

  it("keeps a several-start card for the desktop when another surface says allow without per-start answers", async () => {
    const { wc, gate, spawned, audit } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    expect(gate.resolve(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac })).toBeNull();
    expect(spawned).toEqual([]);
    expect(audit().some((row) => row.event === "approval_native_desktop_required" && row.requestId === card.id)).toBe(true);
    gate.resolveFromDesktopRenderer(card.id, {
      requestId: card.id, choice: "allow-once", extensionStartChoices: answers(card, ["no", "yes", "no"]), nonce: card.nonce, hmac: card.hmac,
    }, wc as never);
    await settling;
    expect(spawned).toEqual(["mcp-stdio:b"]);
  });

  it("takes one start's answer at a time from a surface that shows one start at a time, and settles when every start has one", async () => {
    const { wc, gate, spawned, audit } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    const [first, second, third] = rowsOf(card).map((row) => row.id);
    const row = (extensionStartRow: string | undefined, choice: "allow-once" | "deny-once") =>
      gate.resolve(card.id, { requestId: card.id, choice, extensionStartRow: extensionStartRow ?? "", nonce: card.nonce, hmac: card.hmac }, "platform-bridge");
    expect(row(first, "allow-once")).toMatchObject({ choice: "allow-once" });
    // A row the card did not list, a row already answered, and a row answer that also carries a whole map: none is an answer.
    expect(row("plugin-child:a", "allow-once")).toBeNull();
    expect(row(first, "deny-once")).toBeNull();
    expect(gate.resolve(card.id, { requestId: card.id, choice: "allow-once", extensionStartRow: second ?? "", extensionStartChoices: answers(card, ["yes", "yes", "yes"]), nonce: card.nonce, hmac: card.hmac }, "platform-bridge")).toBeNull();
    expect(gate.pendingCount).toBe(1);
    expect(spawned).toEqual([]);
    expect(row(second, "deny-once")).toMatchObject({ choice: "deny-once" });
    expect(row(third, "allow-once")).toMatchObject({ choice: "allow-once", extensionStartChoices: { [first ?? ""]: "yes", [second ?? ""]: "no", [third ?? ""]: "yes" } });
    await settling;
    expect(spawned).toEqual(["plugin-child:a", "plugin-child:c"]);
    expect(audit().filter((line) => line.event === "approval_extension_start_row" && line.requestId === card.id)).toHaveLength(3);
    expect(audit().filter((line) => line.event === "approval_extension_start_row_rejected" && line.requestId === card.id)).toHaveLength(3);
  });

  it("shows the desk card each row another surface answered, and the desk answer for the rest settles the card exactly once", async () => {
    const { wc, gate, spawned, notify } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    const [first, second, third] = rowsOf(card).map((row) => row.id);
    gate.resolve(card.id, { requestId: card.id, choice: "deny-once", extensionStartRow: first ?? "", nonce: card.nonce, hmac: card.hmac }, "platform-bridge");
    // The same card again, to the window that holds it, now naming the answered row. Its signed contents are unchanged.
    const updated = await cardSent(wc, 2);
    expect(updated).toMatchObject({ id: card.id, nonce: card.nonce, hmac: card.hmac, args: card.args, extensionStartAnswered: { [first ?? ""]: "no" } });
    gate.resolve(card.id, { requestId: card.id, choice: "allow-once", extensionStartRow: second ?? "", nonce: card.nonce, hmac: card.hmac }, "platform-bridge");
    expect(await cardSent(wc, 3)).toMatchObject({ id: card.id, extensionStartAnswered: { [first ?? ""]: "no", [second ?? ""]: "yes" } });
    // A window that loads now is handed the card with the answered rows on it.
    expect(gate.listPendingRendererRequests(wc as never)).toMatchObject([{ id: card.id, extensionStartAnswered: { [first ?? ""]: "no", [second ?? ""]: "yes" } }]);
    // The desk confirms: it echoes the answered rows and decides the one that is left.
    const desk = { requestId: card.id, choice: "allow-once" as const, extensionStartChoices: { [first ?? ""]: "no", [second ?? ""]: "yes", [third ?? ""]: "yes" } as const, nonce: card.nonce, hmac: card.hmac };
    expect(gate.resolveFromDesktopRenderer(card.id, desk, wc as never)).toMatchObject({ choice: "allow-once", extensionStartChoices: desk.extensionStartChoices });
    // The same answer again, and a late row answer, find nothing to settle.
    expect(gate.resolveFromDesktopRenderer(card.id, desk, wc as never)).toBeNull();
    expect(gate.resolve(card.id, { requestId: card.id, choice: "allow-once", extensionStartRow: third ?? "", nonce: card.nonce, hmac: card.hmac }, "platform-bridge")).toBeNull();
    await settling;
    expect(spawned).toEqual(["mcp-stdio:b", "plugin-child:c"]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: "plugin-child:a" }), "declined");
    for (const key of KEYS) expect(takeExtensionStartGrant(key)).toBeUndefined();
    expect(sentApprovalCards(wc)).toHaveLength(3);
  });

  it("refuses a row answer whose signature is not the card's, and settles nothing with it", async () => {
    const { wc, gate, spawned } = waitingStarts();
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    const decision = gate.resolve(card.id, { requestId: card.id, choice: "allow-once", extensionStartRow: rowsOf(card)[0]?.id ?? "", nonce: card.nonce, hmac: "0".repeat(64) }, "platform-bridge");
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
    await settling;
    expect(spawned).toEqual([]);
  });

  it("denies a pending extension start when an unattended row answer triggers re-presentation", async () => {
    const { wc, gate, audit } = makeGate();
    const answer = gate.requestAndWait({
      id: "start-refresh", category: "tool", kind: "extension-start", toolName: "extension_start", reason: "Start helpers?",
      createdAt: Date.now(), sessionId: SESSION.sessionId,
      args: { isolation: "none", starts: ["first", "second"].map(id => ({ id, label: id, kind: "plugin-child", cause: "no-backend" })) },
      allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, forceExplicit: true,
    });
    try {
      const card = await cardSent(wc);
      expect(gate.pendingCount).toBe(1);
      const decision = turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, () => gate.resolve(card.id, {
        requestId: card.id, choice: "allow-once", extensionStartRow: "first", nonce: card.nonce, hmac: card.hmac,
      }, "platform-bridge"));
      expect(gate.pendingCount).toBe(0);
      expect(decision).toMatchObject({ choice: "deny-once", reasonCode: "unattended-approval-denied" });
      expect(await answer).toBe(decision);
      expect(isHostApprovalRejectedDecision(decision)).toBe(true);
      expect(sentApprovalCards(wc)).toHaveLength(1);
      expect(audit()).toEqual(expect.arrayContaining([expect.objectContaining({ event: "approval_response_refused", reasonCode: "unattended-approval-denied" })]));
    } finally {
      gate.disposeAll();
    }
  });

  it("lets one allow answer a card that lists one start, as before", async () => {
    const { wc, gate, spawned } = waitingStarts(["plugin-child:a"]);
    const settling = settlePendingExtensionStarts(SESSION);
    const card = await cardSent(wc);
    gate.resolve(card.id, { requestId: card.id, choice: "allow-once", nonce: card.nonce, hmac: card.hmac });
    await settling;
    expect(spawned).toEqual(["plugin-child:a"]);
  });

  it("shows the desk each row id as the gate offered it, even one the display masker would rewrite, so the desk answer settles the card", async () => {
    // A random row id can read as a phone or card number. This one does: the first assertion pins it, so the test cannot pass because the masker changed.
    const MASKABLE = "77cae1e1-7082-4966-a6fb-301812345678";
    expect(maskSensitiveData(MASKABLE).masked).not.toBe(MASKABLE);
    const { wc, gate, audit } = makeGate();
    const ids = ["row-a", MASKABLE, "row-c"];
    const answer = gate.requestAndWait({
      id: "start-1", category: "tool", kind: "extension-start", toolName: "extension_start", reason: "r", createdAt: Date.now(), sessionId: "session-1",
      args: { isolation: "none", starts: ids.map((id) => ({ id, label: `notes ${id === MASKABLE ? "301812345678" : id}`, kind: "plugin-child", cause: "no-backend" })) },
      allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, forceExplicit: true,
    });
    const card = await cardSent(wc);
    // The ids are the keys the answers name; the labels are content and stay masked.
    expect(rowsOf(card).map((row) => row.id)).toEqual(ids);
    expect(rowsOf(card)[1]?.label).toBe(maskSensitiveData("notes 301812345678").masked);
    // Another surface answers two rows first: no, then yes.
    gate.resolve(card.id, { requestId: card.id, choice: "deny-once", extensionStartRow: "row-a", nonce: card.nonce, hmac: card.hmac }, "platform-bridge");
    gate.resolve(card.id, { requestId: card.id, choice: "allow-once", extensionStartRow: MASKABLE, nonce: card.nonce, hmac: card.hmac }, "platform-bridge");
    const resent = await cardSent(wc, 3);
    // The re-sent card names its answered rows by the same ids it lists.
    expect(Object.keys(resent.extensionStartAnswered ?? {}).sort()).toEqual(rowsOf(resent).map((row) => row.id).filter((id) => id !== "row-c").sort());
    // The desk answers every row it was shown; the first answers stand.
    const settled = gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", extensionStartChoices: answers(resent, ["yes", "no", "yes"]), nonce: card.nonce, hmac: card.hmac }, wc as never);
    expect(settled).toMatchObject({ choice: "allow-once", extensionStartChoices: { "row-a": "no", [MASKABLE]: "yes", "row-c": "yes" } });
    await expect(answer).resolves.toBe(settled);
    expect(audit().filter((row) => row.event === "approval_extension_start_row_late")).toHaveLength(2);
    expect(audit().filter((row) => row.event === "approval_extension_start_answers_rejected")).toEqual([]);
  });

  it("refuses per-start answers on a request that is not an extension-start card", async () => {
    const { wc, gate } = makeGate();
    const answer = gate.requestAndWait({ id: "tool-1", category: "tool", toolName: "write_file", args: { path: "a" }, reason: "r", createdAt: Date.now(), sessionId: "session-1" });
    const card = await cardSent(wc);
    gate.resolveFromDesktopRenderer(card.id, { requestId: card.id, choice: "allow-once", extensionStartChoices: { a: "yes" }, nonce: card.nonce, hmac: card.hmac }, wc as never);
    const decision = await answer;
    expect(decision.choice).toBe("deny-once");
    expect(isHostApprovalRejectedDecision(decision)).toBe(true);
  });

  it("accepts only a fully specified request", async () => {
    const { gate } = makeGate();
    const request = (overrides: Partial<ApprovalRequestInput>): ApprovalRequestInput => ({
      id: "x", category: "tool", kind: "extension-start", toolName: "extension_start", reason: "r", createdAt: Date.now(), sessionId: "session-1",
      args: { isolation: "none", starts: [{ id: "r1", label: "a", kind: "plugin-child", cause: "no-backend" }] },
      allowedChoices: ["allow-once", "deny-once"], durableApprovalRecordAllowed: false, forceExplicit: true, ...overrides,
    });
    const row = { id: "r1", label: "a", kind: "plugin-child", cause: "no-backend" };
    for (const broken of [
      request({ args: { starts: [] } }), request({ args: { starts: [row, row] } }), request({ args: { starts: [{ ...row, kind: "shell" }] } }),
      request({ allowedChoices: ["allow-once", "allow-always", "deny-once"] }), request({ durableApprovalRecordAllowed: true }),
      (({ forceExplicit: _unforced, ...unforced }) => unforced)(request({})), request({ sessionId: undefined }),
    ]) await expect(gate.requestAndWait(broken)).rejects.toThrow("approval: an extension-start request");
  });
});
