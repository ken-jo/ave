/** The path questions between a person's answer and the start of the approved command, against the real native helper. */
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Ffi from "koffi";
import { afterEach, describe, expect, inject, it, type TestContext, vi } from "vitest";
import { windowsPeImageDigest } from "../../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { allowOnceCardAnswer } from "../../../__tests__/support/approval-card-answer.js";
import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { requireMxcCapability } from "../../../__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { PermissionTestResources } from "../../../permissions/__tests__/test-resources.js";
import { ApprovalGate, type ApprovalRequest, IPC_APPROVAL_REQUEST } from "../../../permissions/approval-gate.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../../permissions/mxc-runtime-root.js";
import { initializeOsSandbox, resetOsSandbox } from "../../../permissions/os-sandbox.js";
import { PermissionManager } from "../../../permissions/permission-manager.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../../permissions/sandbox-capability.js";
import * as shellResolver from "../../../lib/shell-resolver.js";
import { PERMISSIONS } from "../../../shared/ipc-channels.js";
import { setAveHomePrivacyAtBoot } from "../../../shared/ave-home.js";
import * as policyHome from "../../../shared/policy-home.js";
import { stopWindowsRuntimePathFacts } from "../../../shared/windows-boot-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { ToolExecutor } from "../../../tools/executor.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { BashTool, PowerShellTool } from "../../../tools/shell-tools.js";
import { userPermissionContext } from "../../../tools/__tests__/tool-context-fixture.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); }) },
  session: { defaultSession: { resolveProxy: vi.fn(async () => "DIRECT") } },
}));

const workerHome = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock("../../../main/runtime-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../main/runtime-paths.js")>();
  return { ...actual, getRuntimePaths: () => ({ ...actual.getRuntimePaths(), ...(workerHome.dir === undefined ? {} : { mainDir: workerHome.dir }) }) };
});
// Every identity question, the one-shot helpers among them and every program started, in order; `before` runs ahead of a question.
const log = vi.hoisted(() => ({ entries: [] as Array<{ kind: "question" | "one-shot" | "start"; what: string }>, before: undefined as ((index: number) => void) | undefined }));
const sessions = vi.hoisted(() => [] as Array<{ handles: { process: number | bigint } }>);
vi.mock("../../../shared/windows-boot-path-facts-job.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/windows-boot-path-facts-job.js")>();
  return { ...actual, startWindowsBootPathFactsProcess: (...args: Parameters<typeof actual.startWindowsBootPathFactsProcess>) => {
    const started = actual.startWindowsBootPathFactsProcess(...args);
    if (started !== undefined && args[4] !== "drive") sessions.push(started);
    return started;
  } };
});
vi.mock("../../../shared/windows-boot-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/windows-boot-path-facts.js")>();
  const readWindowsBootPathFacts: typeof actual.readWindowsBootPathFacts = (...args) => {
    log.before?.(log.entries.filter(entry => entry.kind === "question").length);
    log.entries.push({ kind: "question", what: args[1].join(" ") });
    return actual.readWindowsBootPathFacts(...args);
  };
  return { ...actual, readWindowsBootPathFacts };
});
vi.mock("../../../shared/sync-process.js", async () => (await import("../../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileSync = ((file: string, args: string[], ...rest: unknown[]) => {
    if (/ave-path-kind\.exe$/iu.test(file)) log.entries.push({ kind: "one-shot", what: args.join(" ") });
    return (actual.execFileSync as (file: string, ...args: unknown[]) => unknown)(file, args, ...rest);
  }) as typeof actual.execFileSync;
  const spawn = ((file: string, args: string[], ...rest: unknown[]) => {
    log.entries.push({ kind: "start", what: [file, ...args].join(" ") });
    return (actual.spawn as (file: string, ...args: unknown[]) => unknown)(file, args, ...rest);
  }) as typeof actual.spawn;
  return { ...actual, execFileSync, spawn, default: { ...actual, execFileSync, spawn } };
});

const resources = new PermissionTestResources();
const SESSION = "approval-path-facts";
const TIMEOUT = { timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs };
const FOLDER = "--pin ~/project", PROGRAM = "--pin <git>/sort.exe";
const SORT = "sort list.txt";
const times = (count: number, ...what: string[]) => Array.from({ length: count }, () => what).flat();
const QUESTIONS = {
  bash: { once: times(6, FOLDER), session: times(10, FOLDER), project: [...times(3, FOLDER, PROGRAM), FOLDER, ...times(8, FOLDER, PROGRAM), ...times(5, FOLDER)] },
  powershell: { once: times(6, FOLDER) },
};

/** Ends the live session helper as a crash would. */
function killSessionHelper(): void {
  const ffi: typeof Ffi = createRequire(import.meta.url)("koffi");
  const terminate = ffi.load("kernel32.dll").func("bool __stdcall TerminateProcess(uintptr_t process, uint32 code)");
  const session = sessions.at(-1);
  if (session === undefined || !terminate(session.handles.process, 9)) throw new Error("could not end the session helper");
}

describe.runIf(process.platform === "win32")("path questions after a person's answer", () => {
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); handlers.clear(); workerHome.dir = undefined; log.before = undefined;
    await resetOsSandbox();
    __resetActiveSandboxCapabilityForTest(); __resetSandboxRequestedAtBootForTest(); __resetWindowsSandboxSubstrateForTest();
    await resources.cleanup();
  });

  async function openCard(skip: TestContext["skip"], shell: "bash" | "powershell", command: string, { executionMode, copiedPrograms = false }: { executionMode?: "host"; copiedPrograms?: boolean } = {}) {
    let git = "<git>";
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const root = resources.makeTmpDir("ave-answer-pins-");
    const project = join(root, "project"), home = join(root, "home"), worker = join(root, "main");
    for (const folder of [project, home, worker]) mkdirSync(folder);
    writeFileSync(join(project, "list.txt"), "beta\nalpha\n");
    vi.stubEnv("AVE_HOME", home);
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: join(root, "sealed"), sid: "S-1-5-21-1000" });
    const started = await requireMxcCapability(skip);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(root, "policy-home")]);
    establishMxcRuntimeRoot();
    establishMxcSandboxHomesParent();
    await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
    setShellSandboxRequestedAtBoot(true);
    if (shell === "bash") {
      shellResolver.prepareWindowsBashAtBoot();
      const interpreter = shellResolver.getCachedBashInterpreter();
      if (interpreter === undefined) return skip("Git Bash is not installed");
      git = resolve(dirname(interpreter.cmd), "..", "usr", "bin");
      // Git's own folder is searched first, so a replaceable program needs a copied shell beside it. Neither copy is started.
      if (copiedPrograms) {
        const copies = join(root, "git", "usr", "bin");
        mkdirSync(copies, { recursive: true });
        for (const program of ["bash.exe", "sort.exe"]) copyFileSync(join(git, program), join(copies, program));
        git = copies;
        vi.spyOn(shellResolver, "getCachedBashInterpreter").mockReturnValue({ ...interpreter, cmd: join(copies, "bash.exe"),
          fileStamp: shellResolver.shellInterpreterStamp(join(copies, "bash.exe")) });
      }
      vi.stubEnv("PATH", git);
    }
    const entry = inject("windowsPathFactsWorkerEntry");
    if (entry === undefined) throw new Error("The path-facts worker was not built");
    writeFileSync(join(worker, "windows-boot-path-facts-worker.js"), `import ${JSON.stringify(pathToFileURL(entry).href)};\n`);
    workerHome.dir = worker;
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(readFileSync(resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe"))));

    const shown = deferred<ApprovalRequest>();
    const contents = { id: 101, mainFrame: { url: "file:///application/index.html" }, isDestroyed: () => false,
      send: vi.fn((channel: string, card: ApprovalRequest) => { if (channel === IPC_APPROVAL_REQUEST) shown.resolve(card); }) };
    const window = { isDestroyed: () => false, webContents: contents };
    const gate = new ApprovalGate(testSurface(contents as never));
    const manager = new PermissionManager(join(home, "permissions.json"));
    manager.setMode("strict");
    const registry = new ToolRegistry();
    registry.register(new BashTool()); registry.register(new PowerShellTool());
    const { registerPermissionsHandlers } = await import("../permissions.js");
    registerPermissionsHandlers({ conversationLoop: { permissionManager: manager }, approvalGate: gate, toolRegistry: registry,
      getMainWindow: () => window, getAppWindows: () => [window] } as never);
    const invoke = (channel: string, payload: unknown) => handlers.get(channel)?.({ sender: contents, senderFrame: contents.mainFrame }, payload);
    const running = new ToolExecutor(registry, undefined, manager, undefined, gate).executeAll([{ id: randomUUID(), name: shell,
      input: { command, ...(executionMode === undefined ? {} : { executionMode, justification: "Read a list" }) } }],
      { sessionId: SESSION, executionCwd: project, permissionContext: userPermissionContext({ additionalDirectories: [project] }) });
    const card = await Promise.race([shown.promise, running.then(result => { throw new Error(`no card: ${JSON.stringify(result)}`); })]);
    /** What the approval dialog sends: the rule to remember, then the answer. It sends none when the rule is refused. */
    const answer = async (choice: "once" | "session" | "project") => {
      log.entries.length = 0;
      let saved: { ok: boolean } | undefined;
      if (choice !== "once") saved = await invoke(PERMISSIONS.userApprovalRecord, { requestId: card.id, args: JSON.stringify(card.args), decision: "allow",
        scope: choice === "session" ? "session" : "persistent", verdictAtApproval: gate.getRequestSnapshot(card.id)?.verdictAtApproval,
        rule: { action: "allow", scope: choice }, intent: { inputOrigin: "user-keyboard", userActivation: true } }) as { ok: boolean };
      if (saved?.ok !== false) await invoke(PERMISSIONS.approvalRespond, allowOnceCardAnswer(card));
      else gate.disposeAll();
      const [result] = await running;
      if (result === undefined) throw new Error("The call has no result");
      gate.disposeAll();
      const of = (kind: string) => log.entries.filter(entry => entry.kind === kind).map(entry => entry.what.replaceAll(git, "<git>").replaceAll(root, "~").replaceAll("\\", "/"));
      return { saved, result, questions: of("question"), oneShots: of("one-shot"), commandStarted: of("start").some(what => what.endsWith(command)) };
    };
    const swapFolder = () => { renameSync(project, join(root, "approved")); mkdirSync(project); writeFileSync(join(project, "list.txt"), "other\n"); };
    const swapProgram = () => { const program = join(git, "sort.exe"); renameSync(program, `${program}.approved`); copyFileSync(`${program}.approved`, program); };
    return { answer, swapFolder, swapProgram };
  }

  it.for(["once", "session", "project"] as const)("asks every question of a Git Bash allow (%s) through the shared helper", TIMEOUT, async (choice, { skip }) => {
    const { answer } = await openCard(skip, "bash", SORT);
    const { saved, result, questions, oneShots } = await answer(choice);
    expect(saved).toEqual(choice === "once" ? undefined : { ok: true });
    expect(result.content).toBe("alpha\nbeta");
    expect(questions).toEqual(QUESTIONS.bash[choice]);
    expect(oneShots).toEqual([]);
  });

  it("asks every question of a PowerShell host allow through the shared helper", TIMEOUT, async ({ skip }) => {
    const { answer } = await openCard(skip, "powershell", "Get-Content list.txt", { executionMode: "host" });
    const { result, questions, oneShots } = await answer("once");
    expect(result.content).toBe("beta\nalpha");
    expect(questions).toEqual(QUESTIONS.powershell.once);
    expect(oneShots).toEqual([]);
  });

  it.for(["once", "session", "project"] as const)("asks every question of a contained PowerShell allow (%s) through the shared helper", TIMEOUT, async (choice, { skip }) => {
    // Nothing listens on the discard port; the container starts and the request fails inside it.
    const { answer } = await openCard(skip, "powershell", "Invoke-WebRequest -Method Post -InFile list.txt http://127.0.0.1:9/");
    const { saved, questions, oneShots } = await answer(choice);
    expect(saved).toEqual(choice === "once" ? undefined : { ok: true });
    expect(questions).toContain(FOLDER);
    expect(oneShots.filter(what => what.startsWith("--pin"))).toEqual([]);
  });

  it.for([["folder", 2], ["program", 3]] as const)("refuses to save a rule once its %s was replaced between two questions", TIMEOUT, async ([swapped, index], { skip }) => {
    const { answer, swapFolder, swapProgram } = await openCard(skip, "bash", SORT, { copiedPrograms: swapped === "program" });
    log.before = asked => { if (asked === index) { log.before = undefined; if (swapped === "folder") swapFolder(); else swapProgram(); } };
    const { saved, commandStarted, oneShots } = await answer("project");
    expect(saved).toMatchObject({ ok: false });
    expect(commandStarted).toBe(false);
    expect(oneShots).toEqual([]);
  });

  it.for([false, true])("refuses the start once the folder was replaced before the permit is spent (shared helper killed: %s)", TIMEOUT, async (killed, { skip }) => {
    const { answer, swapFolder } = await openCard(skip, "bash", SORT);
    log.before = asked => { if (asked === 4) { log.before = undefined; swapFolder(); if (killed) killSessionHelper(); } };
    const { result, commandStarted, oneShots } = await answer("once");
    expect(result.is_error).toBe(true);
    expect(commandStarted).toBe(false);
    expect(oneShots).toEqual(killed ? [FOLDER] : []);
  });

  it("saves and starts with a one-shot answer to the question the shared helper died on", TIMEOUT, async ({ skip }) => {
    const { answer } = await openCard(skip, "bash", SORT);
    log.before = asked => { if (asked === 3) { log.before = undefined; killSessionHelper(); } };
    const { saved, result, questions, oneShots } = await answer("project");
    expect(saved).toEqual({ ok: true });
    expect(result.content).toBe("alpha\nbeta");
    expect(questions).toEqual(QUESTIONS.bash.project);
    expect(oneShots[0]).toBe(PROGRAM);
  });

  // Last: a closed shared helper stays closed for this file.
  it("saves and starts with one-shot answers after the shared helper was closed", TIMEOUT, async ({ skip }) => {
    const { answer } = await openCard(skip, "bash", SORT);
    log.before = asked => { if (asked === 3) { log.before = undefined; void stopWindowsRuntimePathFacts(AbortSignal.timeout(TIMEOUT.timeout)); } };
    const { saved, result, questions, oneShots } = await answer("project");
    expect(saved).toEqual({ ok: true });
    expect(result.content).toBe("alpha\nbeta");
    expect(questions).toEqual(QUESTIONS.bash.project);
    expect(oneShots).toEqual(QUESTIONS.bash.project.slice(3));
  });
});
