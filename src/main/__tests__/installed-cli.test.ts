import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, promises as fs, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completeCodexSchemas } from "../../__tests__/support/codex-protocol-schemas.js";
import { nativeExecutableBytes, normalizeFixtureAncestorPermissions } from "../../__tests__/support/native-executable.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { AcpSubscriptionRuntimeClient } from "../acp-subscription-runtime-client.js";
import { ClaudeCodeSubscriptionClient } from "../claude-code-subscription-client.js";
import { CODEX_DISABLED_FEATURES } from "../codex-conversation-runtime.js";
import { createPrivateDirectories } from "../codex-executable-location.js";
import { CodexUserRuntimeLocator } from "../codex-user-runtime.js";
import { InstalledCliCheck, InstalledCliUnsettledError, isStartableCliPath, resolveRunnableFile } from "../installed-cli.js";
import { RuntimeProcessFixture } from "./support/runtime-process.js";
import { withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

vi.mock("node:child_process", async (importOriginal) =>
  (await import("../../__tests__/support/native-executable.js")).maskFixtureAncestorAcl(await importOriginal<typeof import("node:child_process")>()));

const WINDOWS = process.platform === "win32";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

// Later than every earlier write, so an update never lands on the same time stamp.
let clock = 1_700_000_000;
function writeProgram(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeFileSync(path, nativeExecutableBytes());
  chmodSync(path, 0o755);
  clock += 10;
  utimesSync(path, clock, clock);
}

interface Runtime {
  /** Starts as a message would; answers with the file it would run. */
  readonly start: () => Promise<string>;
}
interface Inputs {
  readonly root: string;
  readonly program: string;
  /** Answers one question put to the program and counts the full checks, each of which asks for the version once. */
  readonly ask: (executable: string, args: readonly string[]) => string;
}

function answering(ask: Inputs["ask"]) {
  return (command: string, args: readonly string[]): ChildProcess => {
    const child = new RuntimeProcessFixture();
    const output = ask(command, args);
    setImmediate(() => { child.stdout.end(output); child.stdout.once("close", () => child.emit("close", 0)); child.stdout.resume(); });
    return child as unknown as ChildProcess;
  };
}

function acpRuntime(provider: "kimi-code" | "grok-build") {
  return ({ root, program, ask }: Inputs): Runtime => {
    const client = new AcpSubscriptionRuntimeClient({
      provider, runtimeHome: join(root, "home"), workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "temp"),
      executablePath: program, spawn: answering(ask),
    });
    return { start: () => client.checkedExecutable() };
  };
}

const RUNTIMES: readonly { readonly name: string; readonly file: string; readonly missing: string; readonly version: string; readonly open: (inputs: Inputs) => Runtime }[] = [
  {
    name: "claude-code", file: "claude", missing: "claude-code-runtime-not-configured", version: "2.1.200 (Claude Code)\n",
    open: ({ root, program, ask }) => {
      const client = new ClaudeCodeSubscriptionClient({
        runtimeHome: join(root, "home"), workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "temp"),
        releaseFetch: vi.fn<typeof fetch>(), candidates: () => [program], _admitExecutableForTest: async () => undefined, spawn: answering(ask),
      });
      // A program that went missing takes the sign-in proof with it; the next message proves it again.
      return { start: () => client.verifiedRuntime().catch(async (error: { code?: string }) => {
        if (error.code !== "claude-code-runtime-unverified") throw error;
        await client.verify();
        return client.verifiedRuntime();
      }) };
    },
  },
  {
    name: "codex", file: "codex", missing: "codex-runtime-not-installed", version: "codex-cli 0.153.4\n",
    open: ({ root, program, ask }) => {
      const locator = new CodexUserRuntimeLocator({
        runtimeHome: join(root, "home"), runtimeDirectory: join(root, "home", "runtime"), sqliteHome: join(root, "sqlite"),
        workspaceDir: join(root, "workspace"), runtimeTempDir: join(root, "temp"),
        env: { PATH: dirname(program) }, homeDir: join(root, "user"),
        run: async (executable, args) => ({ code: 0, stdout: ask(executable, args) }),
      });
      return { start: async () => (await locator.resolve()).executable };
    },
  },
  { name: "kimi-code", file: "kimi", missing: "acp-runtime-invalid-executable", version: "kimi 1.2.3\n", open: acpRuntime("kimi-code") },
  { name: "grok-build", file: "grok", missing: "acp-runtime-invalid-executable", version: "grok 0.2.116\n", open: acpRuntime("grok-build") },
];

async function fixture(runtime: (typeof RUNTIMES)[number]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-installed-cli-")));
  roots.push(root);
  normalizeFixtureAncestorPermissions(root);
  const home = join(root, "home");
  await createPrivateDirectories([home, join(home, "runtime"), join(root, "sqlite"), join(root, "workspace"), join(root, "temp")]);
  const program = join(root, "installed", WINDOWS ? `${runtime.file}.exe` : runtime.file);
  const count = { checks: 0 };
  const ran = new Set<string>();
  const ask: Inputs["ask"] = (executable, args) => {
    ran.add(executable);
    if (args.includes("--version")) {
      count.checks += 1;
      return runtime.version;
    }
    if (args[0] === "auth") {
      return args.includes("--help") ? "Commands:\n  login\n  logout\n  status\n"
        : JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
    }
    if (args[0] === "features") return CODEX_DISABLED_FEATURES.map((name) => `${name}  stable  true`).join("\n");
    const folder = args[args.indexOf("--out") + 1];
    if (args.includes("--out") && folder) {
      for (const [name, document] of Object.entries(completeCodexSchemas())) {
        writeFileSync(join(folder, name), JSON.stringify(document));
      }
      return "";
    }
    throw new Error(`Unexpected question: ${args.join(" ")}`);
  };
  return { root, program, count, ran, copies: () => readdirSync(join(home, "runtime")), ...runtime.open({ root, program, ask }) };
}

describe.each(RUNTIMES)("the installed $name program", (runtime) => {
  it("is checked at the first start and runs from where it is installed, without a copy", async () => {
    const { program, start, count, ran, copies } = await fixture(runtime);
    writeProgram(program);
    await expect(start()).resolves.toBe(program);
    expect(count.checks).toBe(1);
    expect([...ran]).toEqual([program]);
    expect(copies()).toEqual([]);
  });

  it("starts again without a full check", async () => {
    const { program, start, count } = await fixture(runtime);
    writeProgram(program);
    for (let message = 0; message < 4; message += 1) await start();
    expect(count.checks).toBe(1);
  });

  it("is checked again once after an update in place", async () => {
    const { program, start, count } = await fixture(runtime);
    writeProgram(program);
    await start();
    writeProgram(program);
    await expect(start()).resolves.toBe(program);
    await start();
    expect(count.checks).toBe(2);
  });

  it("is checked again once after another file took its place", async () => {
    const { root, program, start, count } = await fixture(runtime);
    writeProgram(program);
    await start();
    writeProgram(join(root, "staged"));
    renameSync(join(root, "staged"), program);
    await expect(start()).resolves.toBe(program);
    await start();
    expect(count.checks).toBe(2);
  });

  it("is reported missing, and found once it is installed", async () => {
    const { program, start, count } = await fixture(runtime);
    await expect(start()).rejects.toMatchObject({ code: runtime.missing });
    expect(count.checks).toBe(0);
    writeProgram(program);
    await expect(start()).resolves.toBe(program);
  });

  it.runIf(!WINDOWS)("is passed over, like in a shell, when the file is not executable", async () => {
    const { program, start, count } = await fixture(runtime);
    writeProgram(program);
    chmodSync(program, 0o644);
    await expect(start()).rejects.toMatchObject({ code: runtime.missing });
    expect(count.checks).toBe(0);
  });

  it("is reported missing after it was removed while it ran", async () => {
    const { program, start, count } = await fixture(runtime);
    writeProgram(program);
    await start();
    rmSync(program);
    await expect(start()).rejects.toMatchObject({ code: runtime.missing });
    writeProgram(program);
    await expect(start()).resolves.toBe(program);
    expect(count.checks).toBe(2);
  });

  it.runIf(canCreateSymlinks())("is checked again when its link points to a new version", async () => {
    const { root, program, start, count } = await fixture(runtime);
    const [first, second] = ["1", "2"].map((version) => join(root, "versions", version, WINDOWS ? "program.exe" : "program")) as [string, string];
    writeProgram(first);
    writeProgram(second);
    mkdirSync(dirname(program), { mode: 0o755 });
    symlinkSync(first, program);
    await expect(start()).resolves.toBe(first);
    rmSync(program);
    symlinkSync(second, program);
    await expect(start()).resolves.toBe(second);
    expect(count.checks).toBe(2);
  });
});

describe("Windows program paths", () => {
  it.each([
    ["C:\\tools\\cli.exe", true, true], ["\\\\server\\share\\cli.exe", false, true],
    ["\\\\?\\C:\\cli.exe", false, false], ["C:cli.exe", false, false],
  ])("%s", (path, usual, withShares) => {
    expect(isStartableCliPath(path, "win32", { names: /\.exe$/iu })).toBe(usual);
    expect(isStartableCliPath(path, "win32", { names: /\.exe$/iu, shares: true })).toBe(withShares);
  });
});

describe("a program that changes during its own check", () => {
  async function changing(changes: number) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-installed-cli-")));
    roots.push(root);
    const program = join(root, "program.exe");
    writeProgram(program);
    let checks = 0;
    const check = new InstalledCliCheck<string>({
      candidates: () => [program],
      resolve: (candidate) => resolveRunnableFile(candidate, process.platform, { names: /\.exe$/iu }),
      qualify: async ({ executable }) => {
        checks += 1;
        if (checks <= changes) writeProgram(program);
        return `version of ${(await fs.stat(executable)).mtimeMs}`;
      },
      isVerdict: () => true,
    });
    return { check, program, checks: () => checks };
  }

  it("is checked once more, and the second answer counts", async () => {
    const { check, program, checks } = await changing(1);
    const started = await check.current();
    expect(started).toEqual({ executable: program, checked: `version of ${clock * 1000}` });
    expect(checks()).toBe(2);
  });

  it("is not started when it changes again", async () => {
    const { check, checks } = await changing(9);
    await expect(check.current()).rejects.toBeInstanceOf(InstalledCliUnsettledError);
    expect(checks()).toBe(2);
    await expect(check.peek()).resolves.toMatchObject({ checked: null });
  });
});
