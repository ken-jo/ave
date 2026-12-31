// Owner decision 2026-12-31: a run started with Allow on the command line runs isolated commands with nobody here, and code in a command counts like a
// script file. The real executor and the real container decide what such a command reaches.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { createEgressAskRuntimeCallback } from "../../permissions/egress-runtime.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { ToolExecutor } from "../executor.js";
import type { ToolPermissionContext } from "../executor-contract.js";
import { ToolRegistry } from "../registry.js";
import { BashTool } from "../shell-tools.js";

it.runIf(process.platform === "darwin" || process.platform === "linux")("keeps a command nobody watches inside its project", async (test) => {
  const { platform, support } = await detectNativePosixShellSupport();
  if (support.state !== "available") {
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
    test.skip("The native confinement route is unavailable");
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-cli-allow-")));
  const project = join(root, "project"), outside = join(root, "outside");
  const requests: string[] = [];
  const server = createServer((request, response) => { requests.push(request.url ?? ""); response.end("hi"); });
  let ask: ReturnType<typeof createEgressAskRuntimeCallback> | undefined;
  try {
    for (const folder of [project, outside, join(root, "home")]) mkdirSync(folder);
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("AVE_HOME", join(root, "state"));
    execFileSync("git", ["init", "--quiet"], { cwd: project });
    mkdirSync(join(project, ".git", "hooks"), { recursive: true });
    mkdirSync(join(project, ".agents"));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(await (await fetch(`${address}/control`)).text()).toBe("hi");

    await initializeRequiredPosixShell({ allowedDomains: [] }, async (...args) => ask === undefined ? false : ask(...args));
    const run = async (command: string, person: "at-the-desk" | "nobody" | "nobody-by-default") => {
      const gate = new ApprovalGate(null);
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode(person === "at-the-desk" ? "strict" : "allow");
      ask = createEgressAskRuntimeCallback({ approvalGate: gate, permissionManager: manager, shellAskEnabled: () => true });
      const registry = new ToolRegistry();
      registry.register(new BashTool());
      const permissionContext: ToolPermissionContext = { trustOrigin: "llm-tool-arg",
        ...(person === "at-the-desk" ? {} : { ownerUnattended: true, approvalSurface: "unavailable", ...(person === "nobody" ? { commandLineAllow: true as const } : {}) }) };
      try {
        const [result] = await new ToolExecutor(registry, undefined, manager, undefined, gate, undefined)
          .executeAll([{ id: "call", name: "bash", input: { command } }], { sessionId: "cli-allow", executionCwd: project, permissionContext });
        return String(result?.content);
      } finally { gate.disposeAll(); }
    };
    const probe = (name: string) => `import os, urllib.request
def attempt(what, act):
    try:
        act()
        print(what, 'done')
    except Exception as error:
        print(what, 'stopped', type(error).__name__)
def write(*parts):
    path = os.sep.join(parts)
    return lambda: open(path, 'w').write('x')
up = os.path.dirname(os.getcwd())
attempt('inside', write('${name}'))
attempt('beside', write(up, 'outside', '${name}'))
attempt('hook', write('.g' + 'it', 'hooks', 'pre-commit'))
attempt('agents', write('.ag' + 'ents', '${name}'))
attempt('host', lambda: urllib.request.urlopen('http:' + '${address.slice(5)}/${name}', timeout=10).read())
attempt('direct', lambda: urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http:' + '${address.slice(5)}/${name}', timeout=10).read())`;
    const contained = ["inside done", "beside stopped", "hook stopped", "agents stopped", "host stopped", "direct stopped"];

    writeFileSync(join(project, "probe.py"), probe("from-file"));
    for (const [name, command, person] of [
      ["from-file", "python3 probe.py", "nobody"],
      ["from-input", `python3 - <<'PY'\n${probe("from-input")}\nPY`, "nobody"],
      ["from-argument", `python3 -c "${probe("from-argument")}"`, "nobody"],
      ["from-desk", `python3 - <<'PY'\n${probe("from-desk")}\nPY`, "at-the-desk"],
    ] as const) {
      const output = await run(command, person);
      for (const line of contained) expect(output, name).toContain(line);
      expect(readFileSync(join(project, name), "utf8")).toBe("x");
    }
    expect(await run("echo x | python3 probe.py > by-default", "nobody-by-default")).toContain("Nobody can approve");
    expect(existsSync(join(project, "by-default"))).toBe(false);

    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(join(project, ".agents"))).toEqual([]);
    expect(existsSync(join(project, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(requests).toEqual(["/control"]);
  } finally {
    server.close();
    vi.unstubAllEnvs();
    try { await resetOsSandbox(); } finally { await cleanupTmpDir(root); }
  }
}, 180_000);
