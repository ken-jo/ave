import { randomUUID } from "node:crypto";
// Rule "An address of this computer that the user wrote" (docs/architecture/permission-decision-tree.md, owner decision 2026-12-31).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { isTypedOwnAddress, releaseEgressSessions } from "../../permissions/egress-runtime.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { formatAppMessageEnvelope } from "../../shared/mcp-app-message-source.js";
import { reserveTailnetListenerPort } from "../../shared/tailnet-listener-port.js";
import { turnExtensionPolicyContext, withholdSessionAuthorityFor } from "../../shared/turn-extension-policy.js";
import { ConversationInputCommandSchema } from "../../shared/conversation-input-command.js";
import { ownAddressesIn, parseTypedAddresses } from "../../shared/typed-own-address.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createWebFetchTool } from "../../tools/web-fetch.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { GenericMessage, LLMProvider } from "../llm/types.js";
import { carriedOwnAddressMeta, typedOwnAddressesIn, typedOwnAddressMeta } from "../typed-own-address.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolCallRound } from "./support/conversation-loop-fixtures.js";

const SITE = "http://127.0.0.1:62557/";
const ADDRESS = "127.0.0.1 62557";
const typedHere = () => ({ ...userKeyboardTurn(), typedAddresses: [ADDRESS] });

describe("the addresses that a message counts", () => {
  it.each([
    ["a port", `The site is at ${SITE}, use the form`, ["127.0.0.1 62557"]],
    ["no port", "http://localhost and https://localhost/a", ["localhost 80", "localhost 443"]],
    ["IPv6", "open http://[::1]:8080/x", ["::1 8080"]],
    ["the end of a sentence", "See http://localhost:3000. Then (http://127.0.0.1:81)", ["localhost 3000", "127.0.0.1 81"]],
    ["a Korean particle", "주소는 http://localhost:3000에서 열려요", ["localhost 3000"]],
    ["no scheme but a port", "open localhost:3000, 127.0.0.1:8080/admin or ([::1]:81).", ["localhost 3000", "127.0.0.1 8080", "::1 81"]],
    ["no scheme before a Korean particle", "주소:localhost:3000에서 열려요", ["localhost 3000"]],
    ["the word URL before it", "URL:http://localhost:3000", ["localhost 3000"]],
    ["a Korean particle after no port", "http://localhost에서", ["localhost 80"]],
    ["capitals", "HTTP://LOCALHOST:3000/", ["localhost 3000"]],
    ["the home network", "http://192.168.0.5:3000/ http://10.0.0.1/ 172.16.0.9:81 http://172.31.255.1:82에서", ["192.168.0.5 3000", "10.0.0.1 80", "172.16.0.9 81", "172.31.255.1 82"]],
    ["the home network in IPv6", "http://[fd12:3456::1]:3000/ [FC00:0::2]:81", ["fd12:3456::1 3000", "fc00::2 81"]],
  ])("counts %s", (_name, text, addresses) => { expect(ownAddressesIn(text)).toEqual(addresses); });

  it.each([
    ["neither a scheme nor a port", "localhost, 127.0.0.1/admin and [::1]"],
    ["another scheme", "ws://localhost:3000/ ftp:localhost:21"],
    ["no scheme, inside something else", "https://example.com/localhost:3000 example.com/?to=localhost:3000 src/127.0.0.1:80 my-localhost:3000 app.localhost:3000 mylocalhost:3000 1127.0.0.1:80"],
    ["no scheme, with more behind it", "localhost:3000x localhost:3000.example.com localhost:8080:80 127.0.0.1:5432-a localhost:99999 localhost:0"],
    ["no scheme, an e-mail address or credentials", "me@localhost:3000 me:pw@127.0.0.1:3000 localhost:3000@example.com localhost:pw@example.com"],
    ["link-local, metadata, carrier, multicast and public addresses", "http://169.254.169.254/ http://[fe80::1]:80/ http://[::ffff:169.254.169.254]/ http://100.64.0.1:80/ http://224.0.0.1:80/ http://[ff02::1]/ http://172.32.0.1:80/ http://172.15.0.1:80/ http://192.169.0.1/ http://110.0.0.1:80/ http://8.8.8.8/"],
    ["a name of the home network", "http://nas.local:5000/ http://router.lan/ http://10.0.0.1.example.com/ http://fd12.example.com/"],
    ["a home address that is none or has more behind it", "http://192.168.0.256/ 192.168.0.5:99999 192.168.0.5:80x 192.168.0.5:80.example.com http://me:pw@192.168.0.5:80/ http://192.168.0.5:80@example.com/"],
    ["an unspecified address", "http://0.0.0.0:3000/"],
    ["a name below localhost", "http://app.localhost:3000/"],
    ["a longer host in another script", "http://localhost.한국/ http://127.0.0.1.한국/ http://localhost。한국/"],
    ["what was not typed next to it", "\uFFFChttp://localhost:3000/ http://localhost:3000\uFFFC http://localhost:30\uFFFC http://localhost\uFFFC http://localhost.\uFFFC localhost:\uFFFC"],
    ["a longer host", "http://localhost.example.com/ http://127.0.0.1.example.com/ http://localhost-a/"],
    ["credentials", "http://localhost:3000@example.com/ http://localhost!x@example.com/ http://me:pw@localhost:3000/"],
    ["a port that is none", "http://localhost:99999/ http://localhost:0/ http://localhost:3000x/"],
    ["an address inside another", "https://example.com/?next=http://127.0.0.1:3000/ https://example.com/http://127.0.0.1:3000/"],
    ["pasted text", `look\n\n----- Pasted text #1 (1 lines) -----\n${SITE}\n----- end Pasted text #1 -----\n\n`],
    ["pasted text that never ends", `look\n----- Pasted text #1 (1 lines) -----\n${SITE}`],
    ["the text of a file", `look\n\n<file-reference-context trust="untrusted-file-data">\n${SITE}`],
    ["a server's resource", `look <mcp-resource trust="untrusted-server-data" uri="x">${SITE}`],
    ["a quoted line", `> ${SITE}\nwhat is this?`],
    ["an app's message", formatAppMessageEnvelope(SITE, "app:fixture")],
  ])("does not count %s", (_name, text) => { expect(ownAddressesIn(text)).toEqual([]); });

  it("counts what was written around pasted text", () => {
    expect(ownAddressesIn(`http://localhost:1/\n\n----- Pasted text #1 (1 lines) -----\n${SITE}\n----- end Pasted text #1 -----\n\nhttp://localhost:2/`))
      .toEqual(["localhost 1", "localhost 2"]);
  });

  it("reads a long message in linear time", () => {
    const started = performance.now();
    for (const part of ["http://localhost:1", "localhost:1!", "http://localhost", "http://127.0.0.1:1,"]) {
      ownAddressesIn(part.repeat(400_000 / part.length));
    }
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it("takes a whole IPv6 address with its port, also in a queued message", () => {
    const text = "Use http://[fd12:3456:789a:1:abcd:ef01:2345:6789]:8080";
    const typedAddresses = ownAddressesIn(text);
    expect(typedAddresses).toEqual(["fd12:3456:789a:1:abcd:ef01:2345:6789 8080"]);
    expect(parseTypedAddresses(typedAddresses)).toEqual(typedAddresses);
    expect(ConversationInputCommandSchema.safeParse({ kind: "add", generation: randomUUID(), mode: "queue", text, typedAddresses })).toMatchObject({ success: true, data: { typedAddresses } });
  });

  it("counts only what was typed of what the message holds", () => {
    const of = (typed: string[]) => typedOwnAddressMeta("s", `${SITE} http://localhost:1/`, typed).typedOwnAddresses?.addresses;
    expect(of([ADDRESS])).toEqual([ADDRESS]);
    expect(of([])).toBeUndefined();
    expect(of(["localhost 2"])).toBeUndefined();
  });

  it("belongs to the messages of one conversation, also behind a summary", () => {
    const rows: GenericMessage[] = [{ role: "user", content: SITE, meta: typedOwnAddressMeta("s", SITE, "all") }];
    expect(typedOwnAddressesIn(rows, "s")).toEqual(["127.0.0.1 62557"]);
    expect(typedOwnAddressesIn(rows, "fork")).toEqual([]);
    expect(typedOwnAddressesIn([{ role: "user", content: "summary", meta: carriedOwnAddressMeta(rows, "s") }], "s")).toEqual(["127.0.0.1 62557"]);
    expect(carriedOwnAddressMeta(rows, "fork")).toEqual({});
  });
});

describe("web_fetch to an address of this computer", () => {
  let dir: string;
  const fetchPage = vi.fn(async () => new Response("the page", { headers: { "content-type": "text/plain" } }));
  const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string }>(() => ({ choice: "deny-once" as const }));
  let permissionManager: PermissionManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ave-typed-address-"));
    vi.stubEnv("AVE_HOME", join(dir, "state"));
    permissionManager = new PermissionManager(join(dir, "permissions.json"));
    fetchPage.mockClear();
    requestAndWait.mockClear();
  });
  afterEach(async () => {
    releaseEgressSessions(() => true);
    vi.unstubAllEnvs();
    await cleanupTmpDir(dir);
  });

  function makeLoop(url = SITE): ConversationLoop {
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createWebFetchTool(fetchPage as never));
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait } as never }));
    vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(dir);
    (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([toolCallRound("web_fetch", { url }), said("done"), toolCallRound("web_fetch", { url }), said("done")]);
    return loop;
  }

  it.each([
    ["typed here", () => typedHere()],
    ["queued here", () => ({ inputOrigin: "queue-auto" as const, typedAddresses: [ADDRESS] })],
    ["sent over the user's remote connection", (id: string) => ({ inputOrigin: "tailnet-surface" as const, typedAddresses: [ADDRESS], remoteControllerAuthority: remoteConnectionFixture().in(id) })],
    ["sent from the user's paired phone", (id: string) => ({ inputOrigin: "tailnet-surface" as const, remoteControllerAuthority: remoteConnectionFixture({ phone: true }).in(id) })],
    ["sent as a job of the user's own computer", (id: string) => ({ inputOrigin: "own-computer" as const, remoteControllerAuthority: bindRemoteControllerToSession(
      { kind: "own-computer", actorId: "own-computer:pairing", computer: "laptop", isCurrent: () => true }, id) })],
  ])("passes without a card when the message was %s", async (_name, options) => {
    const loop = makeLoop();
    await loop.runTurn(`Use ${SITE}`, undefined, undefined, options(loop.getSessionId()));
    expect(fetchPage).toHaveBeenCalledOnce();
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it.each([
    ["the composer reported nothing typed", () => userKeyboardTurn()],
    ["a command-line run read it from its input", () => ({ inputOrigin: "user-keyboard" as const, unattendedAuthority: issueUnattendedTurnAuthority(), typedAddresses: [] })],
    ["another agent sent it", () => ({ inputOrigin: "agent-message" as const, typedAddresses: [ADDRESS] })],
    ["a messenger sent it", (id: string) => ({ inputOrigin: "platform-bridge" as const, remoteControllerAuthority: bindRemoteControllerToSession({ kind: "platform-bridge", actorId: "a", bridgeBinding: { bridgeId: "b", bridgeEpoch: 1, routeId: "r", routeEpoch: 1, scope: "s" }, bridgeGuard: { isCurrent: () => true } }, id) })],
    ["a page without the owner's pairing sent it", (id: string) => ({ inputOrigin: "tailnet-surface" as const, remoteControllerAuthority: bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet:digest" }, id) })],
  ])("stays closed when %s", async (_name, options) => {
    permissionManager.setMode("allow");
    const loop = makeLoop();
    await loop.runTurn(`Use ${SITE}`, undefined, undefined, options(loop.getSessionId()));
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it.each([["the user", 1], ["an extension", 0]] as const)("follows guidance that %s sent while the turn ran", async (from, calls) => {
    const loop = makeLoop();
    const guide = () => from === "the user" ? loop.queueUserGuidance(`Use ${SITE}`, { typedAddresses: [ADDRESS] }) : loop.queueGuidance(`Use ${SITE}`);
    (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([
      toolCallRound("web_fetch", { url: SITE }), toolCallRound("web_fetch", { url: SITE }), said("done")]);
    let sent = false;
    await loop.runTurn("read the site", { onToolEnd: () => { if (!sent) { sent = true; expect(guide()).toBe("queued"); } } }, undefined, userKeyboardTurn());
    expect(sent).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(calls);
  });

  // Owner decision 2027-01-02: what the person wrote into the task of a schedule counts for that schedule.
  const schedulePolicy = (sessionId: string, place: "own chat" | "connected chat", addresses: readonly string[]) => Object.freeze({
    allowExternalHooks: true, routineProjectApprovalSessionId: sessionId, scheduleOwnAddresses: { sessionId, addresses },
    ...(place === "connected chat" ? { withholdSessionAuthority: true, autonomousHostCommands: true as const } : {}),
  });
  async function runSchedule(loop: ConversationLoop, place: "own chat" | "connected chat", addresses: readonly string[], holder = loop.getSessionId()) {
    const release = place === "connected chat" ? withholdSessionAuthorityFor(loop.getSessionId()) : () => {};
    try {
      await turnExtensionPolicyContext.run({ ...schedulePolicy(loop.getSessionId(), place, addresses), scheduleOwnAddresses: { sessionId: holder, addresses } },
        () => loop.runTurn(`Use ${SITE}`, undefined, undefined, { inputOrigin: "plugin-emitted" }));
    } finally { release(); }
  }

  it("says in the refusal with nobody there that saving the schedule helps", async () => {
    const loop = makeLoop();
    Object.assign(loop.deps ?? {}, { headless: true });
    await runSchedule(loop, "own chat", []);
    expect(fetchPage).not.toHaveBeenCalled();
    expect(JSON.stringify(loop.getHistory().getMessages())).toContain("can open the schedule and save it");
  });

  describe.each(["own chat", "connected chat"] as const)("a schedule in its %s", (place) => {
    it.each(["strict", "allow"] as const)("opens the address of its saved task in %s, and nothing without it", async (mode) => {
      permissionManager.setMode(mode);
      await runSchedule(makeLoop(), place, [ADDRESS]);
      expect(fetchPage).toHaveBeenCalledOnce();
      expect(requestAndWait).not.toHaveBeenCalled();
      fetchPage.mockClear();
      const refused = makeLoop();
      await runSchedule(refused, place, []);
      expect(fetchPage).not.toHaveBeenCalled();
      if (mode === "allow") expect(JSON.stringify(refused.getHistory().getMessages())).toContain("can open the schedule and save it");
    });

    it("opens no other port, and lends the address neither to a helper nor to the next message", async () => {
      permissionManager.setMode("allow");
      await runSchedule(makeLoop("http://localhost:3999/"), place, [ADDRESS]);
      await runSchedule(makeLoop(), place, [ADDRESS], "the-session-that-started-it");
      expect(fetchPage).not.toHaveBeenCalled();
      const loop = makeLoop();
      await runSchedule(loop, place, [ADDRESS]);
      expect(fetchPage).toHaveBeenCalledOnce();
      await loop.runTurn("again", undefined, undefined, userKeyboardTurn());
      expect(fetchPage).toHaveBeenCalledOnce();
    });

    it("does not open what the person typed in the chat", async () => {
      const loop = makeLoop();
      await loop.runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
      expect(fetchPage).toHaveBeenCalledOnce();
      await runSchedule(loop, place, []);
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });
  });

  it("asks where a rule asks, and refuses where a rule denies", async () => {
    await permissionManager.addRulePersist({ pattern: "WebFetch(domain:127.0.0.1)", action: "ask" }, { kind: "user" });
    await makeLoop().runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
    expect(requestAndWait).toHaveBeenCalledOnce();
    await permissionManager.addRulePersist({ pattern: "WebFetch(domain:127.0.0.1)", action: "deny" }, { kind: "user" });
    await makeLoop().runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("holds after a restart for the conversation with the message, and for no copy of it", async () => {
    const first = makeLoop();
    await first.runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
    const id = first.getSessionId();
    const stored = JSON.stringify(first.getHistory().getMessages());
    for (const [opened, calls] of [[id, 1], [crypto.randomUUID(), 0]] as const) {
      releaseEgressSessions(() => true);
      fetchPage.mockClear();
      const loop = makeLoop();
      Object.assign(loop.deps.memoryManager.sessions, { loadSession: () => JSON.parse(stored) as GenericMessage[], saveSession: async () => {} });
      expect(await loop.loadSession(opened)).toBe(true);
      await loop.runTurn("again", undefined, undefined, userKeyboardTurn());
      expect(fetchPage).toHaveBeenCalledTimes(calls);
    }
  });

  it("opens no other port, and does not follow a redirect there", async () => {
    permissionManager.setMode("allow");
    const other = "http://127.0.0.1:62558/";
    await makeLoop(other).runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
    expect(fetchPage).not.toHaveBeenCalled();
    fetchPage.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: other } }));
    await makeLoop().runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  describe("an address of the home network", () => {
    const HOME = "http://192.168.0.5:3000/";
    const run = async (url: string, text: string, input: Record<string, unknown> = {}) => {
      const loop = makeLoop(url);
      (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider([toolCallRound("web_fetch", { url, ...input }), said("done")]);
      await loop.runTurn(text, undefined, undefined, { ...userKeyboardTurn(), typedAddresses: ownAddressesIn(text) });
    };

    it.each((["strict", "auto", "allow"] as const).flatMap((mode) => [HOME, "http://10.1.2.3/", "http://[fd12:3456:789a:1111:2222:3333:4444:5555]:3000/"].map((url) => [mode, url] as const)))("opens in %s as the person wrote it: %s", async (mode, url) => {
      permissionManager.setMode(mode);
      await run(url, `Use ${url}`);
      expect(fetchPage).toHaveBeenCalledOnce();
      expect(requestAndWait).not.toHaveBeenCalled();
    });

    it("still asks for one that the person did not write, and for another port", async () => {
      await run(HOME, "Use the printer", { allowPrivateNetwork: true });
      await run(HOME, "Use http://192.168.0.5:3001/", { allowPrivateNetwork: true });
      expect(requestAndWait).toHaveBeenCalledTimes(2);
      expect(fetchPage).not.toHaveBeenCalled();
    });

    it("does not follow a redirect to another address there", async () => {
      permissionManager.setMode("allow");
      fetchPage.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "http://192.168.0.6:3000/" } }));
      await run(HOME, `Use ${HOME}`);
      expect(fetchPage).toHaveBeenCalledOnce();
    });

    it.each(["http://[fd00:ec2::254]/", "http://[fd20:ce::254]/"])("never opens a metadata address in that range: %s", async (url) => {
      permissionManager.setMode("allow");
      await run(url, `Use ${url}`);
      expect(fetchPage).not.toHaveBeenCalled();
    });
  });

  it("never opens the port of a listener that Ave protects", async () => {
    const release = reserveTailnetListenerPort(62557);
    const loop = makeLoop();
    try {
      await loop.runTurn(`Use ${SITE}`, undefined, undefined, typedHere());
      expect(fetchPage).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect(isTypedOwnAddress(loop.getSessionId(), "127.0.0.1", 62557)).toBe(true);
    expect(isTypedOwnAddress(loop.getSessionId(), "localhost", 62557)).toBe(false);
  });
});
