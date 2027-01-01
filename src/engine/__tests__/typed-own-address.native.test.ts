// Rule "An address of this computer that the user wrote" (docs/architecture/permission-decision-tree.md, owner decision 2026-12-31), on the
// turn's real path: the real tools, the real decision and the real isolated shell against a listener on this computer.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { initializeRequiredPosixShell, shouldSkipNativeSandboxTests } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { userKeyboardTurn } from "../../__tests__/support/user-keyboard-turn.js";
import { createEgressAskRuntimeCallback } from "../../permissions/egress-runtime.js";
import { runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { getHostShellExecutionPlan } from "../../permissions/sandbox-capability.js";
import { issueUnattendedTurnAuthority } from "../../shared/authorization-required.js";
import { ownAddressesIn } from "../../shared/typed-own-address.js";
import { ReadFileTool } from "../../tools/file-tools.js";
import { disposePreparedShellInvocation, prepareShellInvocation } from "../../tools/prepared-shell-invocation.js";
import { ToolRegistry } from "../../tools/registry.js";
import { BashTool } from "../../tools/shell-tools.js";
import { createWebFetchTool } from "../../tools/web-fetch.js";
import { ConversationLoop } from "../conversation-loop.js";
import type { LLMProvider, StreamEvent } from "../llm/types.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolCallRound } from "./support/conversation-loop-fixtures.js";

const call = toolCallRound;
const END = said("done");

const NATIVE = process.platform === "darwin" && !shouldSkipNativeSandboxTests();
if (process.platform === "darwin" && !NATIVE && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
  throw new Error("AVE_REQUIRE_SANDBOX_CASES=1 but the native shell isolation is not available on this macOS host");
}

// The Linux shell keeps its own loopback, so its programs do not take the host's proxy for 127.0.0.1.
describe.runIf(NATIVE)("an address of this computer that the user wrote", () => {
  let root: string, project: string;
  const servers: Server[] = [];
  const seen: string[] = [];
  const ports: number[] = [];
  let permissionManager: PermissionManager;
  // The command has a card of its own, which is answered; every other card is refused and counted.
  const requestAndWait = answeringRequestAndWait<{ id: string; toolName: string; kind?: string }>(({ toolName, kind }) =>
    ({ choice: toolName === "bash" && kind !== "egress-host" ? "allow-once" as const : "deny-once" as const }));
  const addressCards = () => requestAndWait.mock.calls.filter(([request]) => request.toolName !== "bash" || request.kind === "egress-host");

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-typed-address-")));
    project = join(root, "project");
    mkdirSync(project);
    vi.stubEnv("AVE_HOME", join(root, "state"));
    for (const name of ["typed", "other"]) {
      const server = createServer((request, response) => {
        let body = "";
        request.on("data", (part) => { body += part; }).on("end", () => {
          seen.push(`${name} ${request.method} ${request.url} ${body}`);
          response.setHeader("content-type", "text/plain");
          if (request.url === "/move") response.writeHead(302, { location: other() });
          response.end(request.url === "/links" ? `see ${other()}` : `${name} site answered ${request.method}`);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      servers.push(server);
      ports.push((server.address() as AddressInfo).port);
    }
    writeFileSync(join(project, "notes.md"), `The site is at http://127.0.0.1:${ports[0]}/\n`);
    permissionManager = new PermissionManager(join(root, "permissions.json"));
    await initializeRequiredPosixShell({ allowedDomains: [], strictAllowlist: true }, createEgressAskRuntimeCallback({
      approvalGate: { requestAndWait } as never, shellAskEnabled: () => true, permissionManager,
    }));
  }, 120_000);
  afterEach(() => { seen.length = 0; requestAndWait.mockClear(); });
  afterAll(async () => {
    await resetOsSandbox();
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  function makeLoop(mode: "strict" | "allow", rounds: StreamEvent[][], deps: Record<string, unknown>): ConversationLoop {
    const toolRegistry = new ToolRegistry();
    for (const tool of [new ReadFileTool(), new BashTool(), createWebFetchTool(fetch)]) toolRegistry.register(tool);
    permissionManager.setMode(mode);
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({
      toolRegistry, permissionManager, disableSessionPersistence: true, approvalGate: { requestAndWait } as never, ...deps,
    }));
    vi.spyOn(loop, "getSessionExecutionCwd").mockReturnValue(project);
    (loop as unknown as { provider: LLMProvider | null }).provider = new ScriptedTurnProvider(rounds);
    return loop;
  }
  const results = (loop: ConversationLoop) => loop.getHistory().getMessages().filter((row) => row.role === "tool_result").map((row) => String(row.content));
  const typed = () => `http://127.0.0.1:${ports[0]}/`;
  const other = () => `http://127.0.0.1:${ports[1]}/`;
  const getCommand = (url: string) => `curl -q -sS -m 10 ${url}`;
  const postCommand = (url: string) => `curl -q -sS -m 10 -d name=value ${url}`;
  const get = (url: string) => call("bash", { command: getCommand(url) });
  const post = (url: string) => call("bash", { command: postCommand(url) });

  const typedHere = (url: string) => ({ ...userKeyboardTurn(), typedAddresses: ownAddressesIn(url) });

  const NOBODY = { approvalSurface: "unavailable" };
  const commandLineRun = (commandLineAllow = false) => ({ inputOrigin: "user-keyboard" as const, unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow }), typedAddresses: ownAddressesIn(typed()) });
  const task = () => `The site is running at ${typed()}, use the form there`;
  const REFUSED_FETCH = /Web access to this computer is blocked/;
  const REFUSED_CONNECTION = /loopback destination/;

  it("opens it to the page reader and the isolated shell without a card", async () => {
    const loop = makeLoop("strict", [call("web_fetch", { url: typed() }), get(typed()), post(typed()), END], {});
    await loop.runTurn(task(), undefined, undefined, typedHere(typed()));
    expect(addressCards()).toEqual([]);
    const [page, read, sent] = results(loop);
    expect(page).toContain("typed site answered GET");
    expect(read).toContain("typed site answered GET");
    expect(sent).toContain("typed site answered POST");
    expect(seen).toEqual(["typed GET / ", "typed GET / ", "typed POST / name=value"]);
  }, 120_000);

  it("opens it to the page reader of a command-line run with nobody here", async () => {
    const loop = makeLoop("strict", [call("web_fetch", { url: typed() }), END], NOBODY);
    await loop.runTurn(task(), undefined, undefined, commandLineRun());
    expect(results(loop)[0]).toContain("typed site answered GET");
    expect(requestAndWait).not.toHaveBeenCalled();
  }, 120_000);

  it("opens it to an isolated command that runs with nobody here", async () => {
    const loop = makeLoop("strict", [call("web_fetch", { url: typed() }), END], NOBODY);
    await loop.runTurn(task(), undefined, undefined, commandLineRun());
    seen.length = 0;
    const sessionId = loop.getSessionId();
    const run = (id: string, url: string) => {
      const plan = getHostShellExecutionPlan();
      const prepared = prepareShellInvocation({ command: getCommand(url), executionCwd: project, resolvedCwd: project, plan });
      return runWithEffectGateContext({ headless: true, approvalSurface: "unavailable", executionCwd: project, toolName: "bash", sessionId: id,
        permissionContext: { typedAddressesHold: true } }, () => new BashTool().execute({ command: getCommand(url) }, {
        cwd: project, extraAllowedDirectories: [project], metadata: { sessionId: id },
        hostShellExecutionPlan: plan, preparedShellInvocation: prepared,
      })).finally(() => disposePreparedShellInvocation(prepared));
    };
    expect((await run(sessionId, typed())).output).toContain("typed site answered GET");
    expect((await run(sessionId, other())).output).toMatch(REFUSED_CONNECTION);
    expect((await run(randomUUID(), typed())).output).toMatch(REFUSED_CONNECTION);
    expect(seen).toEqual(["typed GET / "]);
    expect(requestAndWait).not.toHaveBeenCalled();
  }, 120_000);

  it("opens it to the commands of a command-line Allow run and keeps what a command printed when another port was refused", async () => {
    const loop = makeLoop("allow", [get(typed()), post(typed()), call("bash", { command: `echo before; ${getCommand(other())}; echo after` }), END], NOBODY);
    await loop.runTurn(task(), undefined, undefined, commandLineRun(true));
    const [read, sent, refused] = results(loop);
    expect(read).toContain("typed site answered GET");
    expect(sent).toContain("typed site answered POST");
    expect(refused).toMatch(REFUSED_CONNECTION);
    expect(refused).toMatch(/before[\s\S]*after/);
    expect(seen).toEqual(["typed GET / ", "typed POST / name=value"]);
    expect(requestAndWait).not.toHaveBeenCalled();
  }, 120_000);

  it("keeps another port closed, also when a page names it or sends the reader there", async () => {
    const loop = makeLoop("allow", [call("web_fetch", { url: `${typed()}links` }), call("web_fetch", { url: other() }), get(other()),
      call("web_fetch", { url: `${typed()}move` }), END], {});
    await loop.runTurn(task(), undefined, undefined, typedHere(typed()));
    const [links, fetched, connected, moved] = results(loop);
    expect(links).toContain(other());
    expect(fetched).toMatch(REFUSED_FETCH);
    expect(connected).toMatch(REFUSED_CONNECTION);
    expect(moved).toContain("error");
    expect(seen).toEqual(["typed GET /links ", "typed GET /move "]);
  }, 120_000);

  it("keeps an address closed that only a file named, while another conversation holds it", async () => {
    const holder = makeLoop("allow", [call("web_fetch", { url: typed() }), END], {});
    await holder.runTurn(task(), undefined, undefined, typedHere(typed()));
    expect(seen).toEqual(["typed GET / "]);
    const loop = makeLoop("allow", [call("read_file", { path: "notes.md" }), call("web_fetch", { url: typed() }), get(typed()), END], {});
    await loop.runTurn("open the site named in the notes", undefined, undefined, userKeyboardTurn());
    const [file, fetched, connected] = results(loop);
    expect(file).toContain(typed());
    expect(fetched).toMatch(REFUSED_FETCH);
    expect(connected).toMatch(REFUSED_CONNECTION);
    expect(seen).toEqual(["typed GET / "]);
  }, 120_000);

  it("still opens it after the turn read a file", async () => {
    const loop = makeLoop("strict", [call("read_file", { path: "notes.md" }), call("web_fetch", { url: typed() }), get(typed()), END], {});
    await loop.runTurn(task(), undefined, undefined, typedHere(typed()));
    expect(addressCards()).toEqual([]);
    expect(seen).toEqual(["typed GET / ", "typed GET / "]);
  }, 120_000);

  it("leaves a deny rule in force", async () => {
    await permissionManager.addRulePersist({ pattern: "Network(localhost)", action: "deny" }, { kind: "user" });
    const named = `http://localhost:${ports[0]}/`;
    const loop = makeLoop("allow", [get(named), END], {});
    await loop.runTurn(`The site is running at ${named}`, undefined, undefined, typedHere(named));
    await permissionManager.removeRule("Network(localhost)", "deny");
    expect(results(loop)).toHaveLength(1);
    expect(seen).toEqual([]);
    const allowed = makeLoop("allow", [get(named), END], {});
    await allowed.runTurn(`The site is running at ${named}`, undefined, undefined, typedHere(named));
    expect(results(allowed)[0]).toContain("typed site answered GET");
  }, 120_000);
});
