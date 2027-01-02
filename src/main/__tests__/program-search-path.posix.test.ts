import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import { McpClient } from "../../mcp/mcp-client.js";
import { buildPolicy, governanceWithPolicy, stdioApproval } from "../../mcp/__tests__/test-helpers.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { ToolRegistry } from "../../tools/registry.js";
import { buildSafeChildEnv, buildUserTerminalEnv } from "../../tools/safe-env.js";
import { completeCharacterSet, completeProgramSearchPath, launchSearchPath, programSearchPathPending } from "../program-search-path.js";
import { processExists } from "../managed-child-processes.js";

withSourceHostResources();

const DESKTOP = "/usr/bin:/bin:/usr/sbin:/sbin";
const FALLBACK = () => ["/opt/example/bin", "/usr/bin"];
const posixIt = it.skipIf(process.platform === "win32");
let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "ave-search-path-")); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(folder, { recursive: true, force: true }); });

/** A made-up login shell. `answer` runs the question Ave asks, as a real shell does. */
function shell(before: string, after = ""): string {
  const file = join(folder, "made-up-sh");
  writeFileSync(file, `#!/bin/sh\nfor question; do :; done\n${before}\n${after}\n`);
  chmodSync(file, 0o755);
  return file;
}
const answer = (path: string) => `PATH='${path}' /bin/sh -c "$question"`;
async function complete(file: string, options: { waitMs?: number; stopMs?: number } = {}) {
  const env: NodeJS.ProcessEnv = { PATH: DESKTOP, SHELL: file, HOME: folder };
  completeProgramSearchPath({ env, platform: "darwin", fallback: FALLBACK, waitMs: 30_000, stopMs: 30_000, ...options });
  expect(env.PATH).toBe(DESKTOP);
  await programSearchPathPending();
  return env;
}

posixIt("takes PATH and nothing else from the login shell, between whatever its start-up files print", async () => {
  const env = await complete(shell(`echo PATH=/wrong; export OTHER=1; ${answer("/home/example/.tool/bin:/usr/bin")}`, "echo bye"));
  expect(env.PATH).toBe("/home/example/.tool/bin:/usr/bin:/bin:/usr/sbin:/sbin");
  expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "SHELL"]);
});

posixIt("gives every child start the completed path, and the person's terminal the one of the start", async () => {
  vi.stubEnv("PATH", DESKTOP);
  vi.stubEnv("SHELL", shell(answer("/home/example/.tool/bin")));
  completeProgramSearchPath({ platform: "darwin", waitMs: 30_000 });
  await programSearchPathPending();
  expect(buildSafeChildEnv().PATH).toBe(`/home/example/.tool/bin:${DESKTOP}`);
  expect(buildUserTerminalEnv({ ...launchSearchPath() }).PATH).toBe(DESKTOP);
});

/** A program only the login shell's PATH has; it leaves a file when it ran. */
function startWithSlowShell(body: string): { ran: () => boolean } {
  const ran = join(folder, "ran");
  mkdirSync(join(folder, "bin"));
  writeFileSync(join(folder, "bin", "made-up-tool"), `#!/bin/sh\n: > '${ran}'\n${body}\n`, { mode: 0o755 });
  vi.stubEnv("AVE_HOME", join(folder, "ave-home"));
  vi.stubEnv("PATH", DESKTOP);
  vi.stubEnv("SHELL", shell(`/bin/sleep 0.5; ${answer(join(folder, "bin"))}`));
  completeProgramSearchPath({ platform: "darwin", fallback: () => [], waitMs: 30_000 });
  return { ran: () => existsSync(ran) };
}

posixIt("holds a hook of the first seconds until the path is there", async () => {
  const tool = startWithSlowShell(`echo '{"decision":"allow"}'`);
  const result = await runOneHookScript(
    { id: "config:PreToolUse#0.0", hookType: "pre", hookPath: "made-up-tool", configDir: folder, command: ["made-up-tool"] },
    { hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {}, sessionId: "s", trustOrigin: "user-keyboard" },
  );
  expect(result.reason).not.toMatch(/ENOENT|not found/u);
  expect(tool.ran()).toBe(true);
});

posixIt("holds a server of the first seconds until the path is there", async () => {
  const tool = startWithSlowShell("exit 0");
  const config = { id: "made-up", transport: "stdio" as const, command: "made-up-tool", args: [], enabled: true };
  const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);
  // The program ends at once, so the handshake fails; that it ran is the point.
  await client.connect().catch(() => undefined);
  expect(tool.ran()).toBe(true);
});

posixIt("drops empty and relative entries", async () => {
  const env = await complete(shell(answer(":.:node_modules/.bin:/home/example/bin:")));
  expect(env.PATH).toBe(`/home/example/bin:${DESKTOP}`);
});

posixIt("runs the shell in the home folder without input", async () => {
  const env = await complete(shell(`if read -r line; then exit 1; fi; ${answer("$PWD")}`.replace("'$PWD'", '"$(/bin/pwd -P)/bin"')));
  expect(env.PATH?.split(":")[0]).toMatch(new RegExp(`${folder.split("/").at(-1)}/bin$`, "u"));
});

posixIt.each([
  ["fails", "exit 3"],
  ["prints no answer", "echo hello"],
  ["answers with no usable folder", answer("bin:.")],
])("adds the system's own folders when the shell %s", async (_name, body) => {
  expect((await complete(shell(body))).PATH).toBe(`${DESKTOP}:/opt/example/bin`);
});

posixIt("adds the system's own folders when the shell is not there", async () => {
  expect((await complete(join(folder, "missing"))).PATH).toBe(`${DESKTOP}:/opt/example/bin`);
});

posixIt("does not wait for a shell that hangs, and stops it", async () => {
  const pidFile = join(folder, "pid");
  const env = await complete(shell(`echo $$ > '${pidFile}'; exec /bin/sleep 600`), { waitMs: 300, stopMs: 4_000 });
  expect(env.PATH).toBe(`${DESKTOP}:/opt/example/bin`);
  await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim(), { timeout: 3_500 }).toMatch(/^\d+$/u);
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(1);
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
});

posixIt("takes the answer of a slow shell after the wait has ended", async () => {
  const env = await complete(shell(`/bin/sleep 1; ${answer("/home/example/bin")}`), { waitMs: 100 });
  expect(env.PATH).toBe(`${DESKTOP}:/opt/example/bin`);
  await expect.poll(() => env.PATH, { timeout: 10_000 }).toBe(`/home/example/bin:${DESKTOP}`);
});

it.each([
  ["a terminal start on macOS", "darwin", `/opt/homebrew/bin:${DESKTOP}`],
  ["a terminal start on Linux", "linux", `/home/example/.local/bin:${DESKTOP}`],
  ["Windows", "win32", "C:\\Windows\\System32"],
  ["Windows without PATH", "win32", undefined],
] as const)("asks no shell for %s", (_name, platform, path) => {
  const env: NodeJS.ProcessEnv = { PATH: path, SHELL: join(folder, "missing") };
  completeProgramSearchPath({ env, platform, fallback: FALLBACK });
  expect(programSearchPathPending()).toBeUndefined();
  expect(env.PATH).toBe(path);
});

const UTF8 = "en_US.UTF-8";
it.each([
  ["a desktop start on macOS", "darwin", {}, { LC_CTYPE: UTF8 }],
  ["empty names on macOS", "darwin", { LANG: "", LC_ALL: "", LC_CTYPE: "" }, { LANG: "", LC_ALL: "", LC_CTYPE: UTF8 }],
  ["LANG", "darwin", { LANG: "ko_KR.UTF-8" }, { LANG: "ko_KR.UTF-8" }],
  ["LC_ALL", "darwin", { LC_ALL: "C" }, { LC_ALL: "C" }],
  ["LC_CTYPE", "darwin", { LC_CTYPE: "C" }, { LC_CTYPE: "C" }],
  ["Linux", "linux", {}, {}],
  ["Windows", "win32", {}, {}],
] as const)("names the character set only where nothing else does: %s", (_name, platform, start, expected) => {
  const env: NodeJS.ProcessEnv = { ...start };
  completeCharacterSet(env, platform);
  expect(env).toEqual(expected);
});

posixIt("gives commands, the person's terminal, hooks and servers the character set", async () => {
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) vi.stubEnv(name, "");
  vi.stubEnv("AVE_HOME", join(folder, "ave-home"));
  completeCharacterSet(process.env, "darwin");
  expect(buildSafeChildEnv().LC_CTYPE).toBe(UTF8);
  expect(buildUserTerminalEnv().LC_CTYPE).toBe(UTF8);
  const tool = (name: string) => {
    const file = join(folder, name);
    writeFileSync(file, `#!/bin/sh\nprintf %s "$LC_CTYPE" > '${file}.told'\necho '{"decision":"allow"}'\n`, { mode: 0o755 });
    return { file, told: () => readFileSync(`${file}.told`, "utf8") };
  };
  const hook = tool("hook"), server = tool("server");
  await runOneHookScript(
    { id: "config:PreToolUse#0.0", hookType: "pre", hookPath: hook.file, configDir: folder, command: [hook.file] },
    { hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {}, sessionId: "s", trustOrigin: "user-keyboard" },
  );
  expect(hook.told()).toBe(UTF8);
  const config = { id: "made-up", transport: "stdio" as const, command: server.file, args: [], enabled: true };
  const client = new McpClient(config, governanceWithPolicy(buildPolicy([stdioApproval(config.id, config.command)])), new ToolRegistry(), unusedNetworkFetch);
  // The program ends at once, so the handshake fails; what it was given is the point.
  await client.connect().catch(() => undefined);
  expect(server.told()).toBe(UTF8);
});
