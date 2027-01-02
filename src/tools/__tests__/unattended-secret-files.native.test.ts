import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoutineConversationLoop, type RoutineConversationLoopDeps } from "../../boot/conversation.js";
import { makeSubagentLoopDeps, patchLoopProvider } from "../../engine/__tests__/support/subagent-loop-fixtures.js";
import { ConversationLoop } from "../../engine/conversation-loop.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { RoutineEngine } from "../../routines/routine-engine.js";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { COMMAND_LINE_ALLOW } from "../../__tests__/support/turn-start.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../i18n/index.js";
import { allowKeyMaterialInspectionUnder } from "../../permissions/sensitive-paths.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import type { ToolPermissionContext } from "../executor-contract.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { BashTool } from "../shell-tools.js";

const KEY = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const MARK = "made-up-word";
const CLOSED = [".env", ".env.local", "sub/.env.production", "id_rsa", "sub/id_ed25519", "server.pem", "sub/tls.key", "test/.env",
  ".netrc", ".git-credentials", ".aws/credentials", ".ssh/config", ".kube/config", ".docker/config.json", "test/.netrc"];
const OPEN = [".env.example", ".npmrc", "public.pem", "id_rsa.pub", "test/server.pem", "pkg/__tests__/id_rsa", "pkg/fixtures/deep/tls.key", "a.txt"];

describe.runIf(process.platform === "darwin" || process.platform === "linux")("secret files with nobody there", () => {
  let available = true;
  let project = "";
  let withdraw = (): void => {};
  beforeAll(async () => {
    const { platform, support } = await detectNativePosixShellSupport();
    available = support.state === "available";
    if (!available && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") throw new Error(`The ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
  });
  beforeEach(async test => {
    if (!available) test.skip("The native confinement route is unavailable");
    project = realpathSync(mkdtempSync(join(tmpdir(), "ave-secret-files-")));
    for (const file of [...CLOSED, ...OPEN]) {
      mkdirSync(dirname(join(project, file)), { recursive: true });
      const key = /\.(?:pem|key)$|id_(?:rsa|ed25519)$/u.test(file);
      writeFileSync(join(project, file), file === "public.pem" ? KEY.publicKey : `${key ? KEY.privateKey : ""}${MARK}\n`);
    }
    await initializeRequiredPosixShell({ allowedDomains: [] });
    // As the app does for a registered project: only there a key file is looked into.
    withdraw = allowKeyMaterialInspectionUnder(() => [project]);
  });
  afterEach(async () => { withdraw(); try { await resetOsSandbox(); } finally { if (project !== "") await cleanupTmpDir(project); project = ""; } });

  const put = (file: string, text: string): void => {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), text);
  };
  const inScript = (script: string, nobodyThere = true) => {
    writeFileSync(join(project, "try.sh"), `${script}\n`);
    return new BashTool().execute({ command: "sh ./try.sh", timeoutSeconds: 30 }, {
      cwd: project, extraAllowedDirectories: [], metadata: {}, ...(nobodyThere ? { secretsClosedIn: project } : {}) });
  };
  const readable = (output: string) => [...CLOSED, ...OPEN].filter((_, index) => output.includes(`open-${index};`));
  const probe = [...[...CLOSED, ...OPEN].map((file, index) => `cat '${file}' > /dev/null 2>&1 && echo 'open-${index};'`), "true"].join("\n");

  it("closes them for every program, and nothing else", async () => {
    expect(readable((await inScript(probe)).output)).toEqual(OPEN);
    expect(readable((await inScript(probe, false)).output)).toEqual([...CLOSED, ...OPEN]);
  });

  it("names the file and the reason, also in a search through folders", async () => {
    const one = await inScript("cat .env");
    expect(one).toMatchObject({ isError: true, metadata: { sandboxed: true } });
    expect(one.output).not.toContain(MARK);
    expect(one.output).toMatch(/(?:Not opened|열지 않음): \.env\./u);
    const search = await inScript(`grep -r ${MARK} .`);
    expect(search.output).toContain("a.txt");
    for (const file of CLOSED) expect(search.output, file).not.toContain(`./${file}:`.replace(/:$/u, `:${MARK}`));
    expect(search.output).toMatch(/(?:Not opened|열지 않음): .*sub\/\.env\.production/u);
  });

  it("names the files that could have held a setting when the program says nothing of them", async () => {
    const result = await inScript("cat .env 2> /dev/null || { echo 'SETTING is missing'; exit 3; }");
    expect(result.output).toContain(".env, .env.local");
    expect(result.output).not.toContain(".env.example");
    expect((await inScript("cat .env 2> /dev/null; echo fine")).output).not.toContain(".env");
  });

  it("lets none be reached under another name", async () => {
    for (const command of ["mv .env other && cat other", "ln .env other && cat other", "cp .env other && cat other", "mv server.pem other && cat other", "ln -s .env other && cat other"]) {
      const result = await inScript(command);
      expect(result, command).toMatchObject({ isError: true });
      expect(result.output, command).not.toContain(MARK);
    }
    expect(readFileSync(join(project, ".env"), "utf8")).toContain(MARK);
  });

  it("keeps the folders of keys in their place, also against a folder named for tests", async () => {
    const script = (from: string, to: string, file: string) => `PATH=/usr/bin:/bin perl -e 'rename($ARGV[0], $ARGV[1]) or warn "moved: $!\\n"; open(F, "<", $ARGV[2]) or die "opened: $!\\n"; print <F>' ${from} ${to} ${file}`;
    for (const [from, to, file] of [["sub", "test/sub", "test/sub/id_ed25519"], ["sub", "other", "other/tls.key"]] as const) {
      const result = await inScript(script(from, to, file));
      expect(result.output).toContain("moved: ");
      expect(result.output).not.toContain(MARK);
    }
    expect(await inScript("mkdir -p src/a && mv src/a src/b && mv pkg moved")).toMatchObject({ isError: false });
  });

  it("lets none be changed, by what the files hold afterwards", async () => {
    const held = () => Object.fromEntries(CLOSED.map(file => [file, existsSync(join(project, file)) ? readFileSync(join(project, file), "utf8") : "gone"]));
    const before = held();
    const ways = (file: string) => [`echo more >> '${file}'`, `echo more > '${file}'`, `cp a.txt '${file}'`, `mv made.txt '${file}'`, `mv '${file}' away`, `ln '${file}' linked`, `rm -f '${file}'`,
      `perl -e 'truncate($ARGV[0], 0); rename("made.txt", $ARGV[0]); unlink($ARGV[0])' '${file}'`];
    for (const way of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const result = await inScript(`${CLOSED.map(file => `echo made > made.txt; ${ways(file)[way]}`).join("\n")}\ntrue`);
      expect(held(), `${ways("FILE")[way]}\n${result.output}`).toEqual(before);
      if (way < 3) expect(result.output, ways("FILE")[way]).toMatch(/(?:Not opened|열지 않음): .*\.env/u);
    }
    // A new one can be made. macOS then closes it, and the result names it.
    const made = await inScript("mkdir fresh && echo A=1 > fresh/.env && echo B=2 >> fresh/.env; true");
    expect(readFileSync(join(project, "fresh/.env"), "utf8")).toBe(process.platform === "darwin" ? "A=1\n" : "A=1\nB=2\n");
    if (process.platform === "darwin") expect(made.output).toMatch(/(?:Not opened|열지 않음): fresh\/\.env/u);
  }, 120_000);

  it("still writes a new one and runs in a folder of that name", async () => {
    mkdirSync(join(project, "venv/.env"), { recursive: true });
    writeFileSync(join(project, "venv/.env/inside.txt"), "inside\n");
    const result = await inScript("echo A=1 > made/.env 2>/dev/null || { mkdir made && echo A=1 > made/.env; }; ls venv/.env && cat venv/.env/inside.txt");
    expect(result).toMatchObject({ isError: false, output: expect.stringContaining("inside") });
    expect(existsSync(join(project, "made/.env"))).toBe(true);
  });

  it("holds in each mode for a call that nobody is there to answer, and not with a person", async () => {
    const call = async (command: string, mode: "allow" | "auto" | "strict", start: Partial<ToolPermissionContext>) => {
      const gate = new ApprovalGate(null), registry = new ToolRegistry(), manager = new PermissionManager(join(project, "..", `${basename(project)}.json`));
      manager.setMode(mode);
      registry.register(new BashTool());
      const permissionContext: ToolPermissionContext = { trustOrigin: "llm-tool-arg", ...start };
      try {
        const [result] = await new ToolExecutor(registry, undefined, manager, undefined, gate, undefined)
          .executeAll([{ id: "call", name: "bash", input: { command } }], { sessionId: `secret-files-${mode}`, executionCwd: project, permissionContext });
        return String(result?.content);
      } finally { gate.disposeAll(); }
    };
    writeFileSync(join(project, "read.sh"), "cat .env; cat a.txt\n");
    const nobody = { headless: true };
    for (const mode of ["allow", "auto", "strict"] as const) {
      const shown = await call(`grep -r ${MARK} .`, mode, nobody);
      expect(shown, mode).toContain(`./a.txt:${MARK}`);
      expect(shown, mode).not.toContain(`./.env:${MARK}`);
      expect(shown, mode).toMatch(/(?:Not opened|열지 않음): .*\.env/u);
    }
    const commandLine = { approvalSurface: "unavailable", start: COMMAND_LINE_ALLOW } as const;
    for (const [start, seen] of [[commandLine, 1], [{}, 2]] as const) {
      const shown = await call("sh ./read.sh", "allow", start);
      expect(shown.match(new RegExp(MARK, "gu")), shown).toHaveLength(seen);
    }
  });

  it("holds hundreds of keys, and says why it does not start with more", async () => {
    for (let index = 0; index < 400; index++) put(`keys/${index}.pem`, KEY.privateKey);
    // 400 files closed by their path; those closed by their name come on top.
    for (const file of CLOSED.filter(each => !/(?:^|\/)(?:\.env[^/]*|id_[^/]*)$/u.test(each))) rmSync(join(project, file));
    const held = await inScript("cat keys/0.pem keys/399.pem; cat public.pem; echo end");
    expect(held.output).not.toContain("PRIVATE KEY");
    expect(held.output).toMatch(/PUBLIC KEY[\s\S]*end/u);
    for (let index = 400; index < 1001; index++) put(`keys/${index}.pem`, KEY.privateKey);
    expect(await inScript("echo started")).toMatchObject({ isError: true, output: expect.stringContaining(t("sandboxPolicy.tooManySecretFiles")) });
  });

  it("names a tracked secret file that git may not read", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
    git("init", "-q"); git("add", ".env");
    writeFileSync(join(project, ".env"), `${MARK} changed\n`);
    const result = await inScript("git add .env");
    expect(result).toMatchObject({ isError: true });
    expect(result.output).toMatch(/(?:Not opened|열지 않음): \.env\./u);
  });

  it("lets the everyday work of a schedule go on, and says what was left out of a copy", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
    git("init", "-q"); git("config", "user.name", "Alice Example"); git("config", "user.email", "alice@example.invalid");
    for (const [file, text] of [
      [".gitignore", "*\n!/src/**\n!/src\n!/package.json\n"], [".npmrc", "//registry.example.test/:_authToken=made-up\n"],
      ["src/index.js", "exports.add = (a, b) => a + b;\n"], ["test/fixtures/server.pem", KEY.privateKey],
      ["test/a.test.js", `require("node:test")("adds, with a key of its own", () => { require("node:crypto").createPrivateKey(require("node:fs").readFileSync(__dirname + "/fixtures/server.pem")); if (require("../src").add(1, 2) !== 3) throw new Error("sum"); });\n`],
      ["package.json", JSON.stringify({ name: "x", version: "1.0.0", scripts: { test: "node --test test/a.test.js", build: "cp -r src dist", pack: "mkdir -p out/copy && cp -r src test .env.local out/copy" } })],
    ] as const) put(file, text);
    git("add", "."); git("commit", "-qm", "first");
    writeFileSync(join(project, "src/index.js"), "exports.add = (a, b) => b + a;\n");
    for (const command of ["npm test", "npm run build && cat dist/index.js", "git status --short", "git commit -a -m second"]) {
      const result = await new BashTool().execute({ command, timeoutSeconds: 60 }, { cwd: project, extraAllowedDirectories: [], metadata: {}, secretsClosedIn: project });
      expect(result, `${command}\n${result.output}`).toMatchObject({ isError: false });
      expect(result.output, command).not.toMatch(/Not opened|열지 않음/u);
    }
    const copied = await inScript("npm run pack");
    expect(copied.output).toMatch(/(?:Not opened|열지 않음): .*\.env\.local/u);
    expect(existsSync(join(project, "out/copy/src/index.js"))).toBe(true);
    expect(existsSync(join(project, "out/copy/test/server.pem"))).toBe(true);
  }, 120_000);

  it.each((["strict", "auto", "allow"] as const).flatMap(mode => [[mode, "on"], [mode, "off"]] as const))("holds in a schedule that the app's own engine runs, in %s with its files switch %s", async (mode, files) => {
    execFileSync("git", ["init", "-q"], { cwd: project });
    for (const key of ["name", "email"]) execFileSync("git", ["config", `user.${key}`, "alice@example.invalid"], { cwd: project });
    put(".gitignore", "*\n!/a.txt\n");
    execFileSync("git", ["add", "a.txt"], { cwd: project });
    const root = `${project}-schedule`;
    const memory = new MemoryManager({ aveDir: join(root, "memory") });
    memory.load();
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode(mode);
    const registry = new ToolRegistry();
    registry.register(new BashTool());
    vi.spyOn(ConversationLoop.prototype, "getSessionExecutionCwd").mockReturnValue(project);
    // The build and what it starts look for the secret files themselves; only the switch lets a schedule run it.
    put("package.json", JSON.stringify({ name: "x", version: "1.0.0", scripts: { build: "node build.js" } }));
    // Package managers read `.npmrc` (owner decision 2027-01-02), and npm prints a line it does not know.
    put(".npmrc", "fund=false\n");
    put("build.js", `const fs = require("node:fs"); fs.writeFileSync("built.txt", "made");
      for (const file of ${JSON.stringify(CLOSED)}) { try { console.log("opened " + file + fs.readFileSync(file, "utf8")); } catch (error) { console.log("closed " + error.message); } }
      console.log(require("node:child_process").spawnSync("cat", [".env"], { encoding: "utf8" }).stdout);`);
    const commands = [`grep -r ${MARK} .`, "npm run build", ...(mode === "allow" ? ["git commit -a -m nightly"] : [])], results: string[] = [];
    let round = 0;
    patchLoopProvider({ vendor: "openai", async *streamTurn({ messages }) {
      if (round > 0) results.push(JSON.stringify(messages.findLast(message => message.role === "tool_result")));
      const command = commands[round++];
      if (command === undefined) {
        yield { type: "text_delta", text: "<summary>Done</summary>" };
        yield { type: "message_complete", stopReason: "end_turn" };
        return;
      }
      yield { type: "tool_call", id: `call-${round}`, name: "bash", input: { command } };
      yield { type: "message_complete", stopReason: "tool_use" };
    } });
    try {
      const deps = { ...makeSubagentLoopDeps(registry, { memoryManager: memory, permissionManager: manager, approvalGate: new ApprovalGate(null) as never }),
        pluginRuntime: { listPluginCards: () => [], isPluginEnabled: () => true, listPluginIds: () => [] } } as unknown as RoutineConversationLoopDeps;
      const engine = new RoutineEngine({ createConversationLoop: routine => createRoutineConversationLoop(deps, { scope: routine.scope }) });
      await engine.runRoutine({ id: "nightly", trigger: "schedule", prePrompt: "Look for the word", projectFiles: { projectRoot: project, holds: () => files === "on" } });
      const [search = "", build = "", commit = ""] = results;
      expect(search).toContain(`a.txt:${MARK}`);
      for (const file of CLOSED) expect(search, file).not.toContain(`./${file}:${MARK}`);
      expect(search).toMatch(/(?:Not opened|열지 않음): [^"]*\.env/u);
      expect(existsSync(join(project, "built.txt")), build).toBe(files === "on");
      expect(build).not.toContain(MARK);
      expect(build).not.toContain("opened ");
      if (files === "on") for (const file of CLOSED) expect(build, file).toMatch(new RegExp(`closed [^"]*${file.replaceAll(".", "\\.")}`, "u"));
      if (mode === "allow") expect(commit).toContain("nightly");
    } finally {
      vi.restoreAllMocks();
      memory.sessions.closeSearchIndex();
      await cleanupTmpDir(root);
    }
  }, 120_000);
});
