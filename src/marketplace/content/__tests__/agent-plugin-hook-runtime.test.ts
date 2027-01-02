import { realpath } from "node:fs/promises";
import { wirePackageGenerations } from "../../../__tests__/support/package-generations.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import { bootWindowsHomeDriftFixture } from "../../../__tests__/support/windows-home-drift.js";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { configureHostResources } from "../../../main/host-resources.js";
import { t } from "../../../i18n/index.js";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { promises as dns } from "node:dns";
import { directHostFetchTransport } from "../../../__tests__/support/host-fetch-transport.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import * as hookRunner from "../../../hooks/script-hook-runner.js";
import { ScriptHookManager } from "../../../hooks/script-hook-manager.js";
import { PluginHookTrustStore } from "../../../hooks/plugin-hook-projection.js";
import type { InstalledAgentPluginRuntime } from "../service.js";
import { AgentPluginHookRuntime } from "../agent-plugin-hook-runtime.js";

registerConfigurationOwner();

const root = mkdtempSync(join(tmpdir(), "ave-agent-hook-runtime-"));
const generationRoot = join(root, "generation");
const dataDir = join(root, "data");
mkdirSync(join(generationRoot, "server"), { recursive: true });
mkdirSync(dataDir);
writeFileSync(join(generationRoot, "server", "hook.cjs"), "process.stdout.write(JSON.stringify({action:'allow',reason:'ran'}))");
const hookFile = (text: string) => [{ path: "server/hook.cjs", data: Buffer.from(text) }];
afterAll(async () => { await cleanupTmpDir(root); });

const HOOK_SOURCE = "process.stdout.write(JSON.stringify({action:'allow',reason:'ran'}))";

// An installation holds exactly the files that were reviewed.
function filesOf(folder: string): InstalledAgentPluginRuntime["content"]["files"] {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return { path: relative(folder, path).replaceAll("\\", "/"), data: readFileSync(path) };
  });
}

function item(version: string, generationId: string, digest: string, files = filesOf(generationRoot), dir = generationRoot): InstalledAgentPluginRuntime {
  return { name: "review-plugin", version, generationId, dir,
    content: { kind: "agent-plugin", files, components: {
      skills: [], mcpServers: {}, prompts: [], agents: [], routineTemplates: [],
      hooks: [{ event: "pre", command: ["node", "${PLUGIN_ROOT}/server/hook.cjs"], timeoutMs: 1500, digest }],
    } } };
}

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

describe("installed hook activation", () => {
  it.runIf(process.platform === "win32")("refuses hook publication after queued projection preparation", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "hook-home-drift-"));
    const fixture = bootWindowsHomeDriftFixture(fixtureRoot);
    const manager = new ScriptHookManager();
    const runtime = new AgentPluginHookRuntime(manager, wirePackageGenerations(manager), {
      trust: new PluginHookTrustStore(),
      dataDirForPackage: async () => {
        const prepared = await realpath(dataDir);
        fixture.restamp();
        return prepared;
      },
    });
    try {
      const installed = item("1.0.0", "a".repeat(64), "b".repeat(64));
      await expect(runtime.activate(installed, [{ kind: "hook", index: 0, digest: "b".repeat(64) }]))
        .rejects.toMatchObject({ reason: "permissions" });
      expect(manager.size()).toBe(0);
    } finally {
      fixture.close();
      await cleanupTmpDir(fixtureRoot);
    }
  });

  it("runs an approved HTTP contribution through the host policy and retains its activation lease", async () => {
    const lookup = vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
    try {
      const manager = new ScriptHookManager();
      const send = vi.fn(async () => new Response('{"action":"allow","reason":"http ran"}'));
      manager.setHttpHookRuntime({ transport: directHostFetchTransport(send as typeof fetch),
        allowedUrls: ["https://hooks.example.com/check"], allowedEnvVars: [], auditTarget: vi.fn() });
      const runtime = new AgentPluginHookRuntime(manager, wirePackageGenerations(manager), { trust: new PluginHookTrustStore(), dataDirForPackage: async () => dataDir });
      const installed = item("1.0.0", "c".repeat(64), "d".repeat(64));
      installed.content.components.hooks = [{ event: "pre", command: [], handlerType: "http",
        http: { url: "https://hooks.example.com/check", method: "POST" }, timeoutMs: 1500, digest: "d".repeat(64) }];
      await runtime.sync([installed]);
      expect(manager.size()).toBe(0);
      await runtime.activate(installed, [{ kind: "hook", index: 0, digest: "d".repeat(64) }]);
      const result = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {}, sessionId: "hook", trustOrigin: "user-keyboard" });
      expect(result.decision).toBe("allow");
      expect(send).toHaveBeenCalledOnce();
      expect(runtime.hasCallsInFlight(installed.name)).toBe(false);
      await runtime.deactivate(installed.name);
    } finally { lookup.mockRestore(); }
  });

  it("requires an exact reviewed digest and asks again after a generation change", async () => {
    const manager = new ScriptHookManager();
    const trust = new PluginHookTrustStore();
    const runtime = new AgentPluginHookRuntime(manager, wirePackageGenerations(manager), { trust, dataDirForPackage: async () => dataDir });
    const first = item("1.0.0", "a".repeat(64), "b".repeat(64));
    await runtime.sync([first]);
    expect(manager.size()).toBe(0);
    await expect(runtime.activate(first, [{ kind: "hook", index: 0, digest: "c".repeat(64) }])).rejects.toThrow(/does not match/);
    expect(manager.size()).toBe(0);
    await runtime.activate(first, [{ kind: "hook", index: 0, digest: "b".repeat(64) }]);
    expect(manager.size()).toBe(1);
    const [reviewed] = manager.hooksOfType("pre");
    expect(reviewed?.owner?.generationId).toBe(first.generationId);
    expect(reviewed?.validateTrust?.()).toBe(true);

    const runChain = vi.spyOn(hookRunner, "runHookChain").mockResolvedValue({
      decision: "allow", reason: "approved hook ran", results: [],
    });
    try {
      const result = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read",
        input: {}, sessionId: "hook", trustOrigin: "user-keyboard" });
      expect(runChain).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ id: reviewed?.id, hookType: "pre", command: reviewed?.command,
          pluginOwner: reviewed?.owner, validateTrust: reviewed?.validateTrust })],
        expect.objectContaining({ hookType: "pre", toolName: "read_file" }),
        expect.anything(),
      );
      expect(result.decision).toBe("allow");
    } finally {
      runChain.mockRestore();
    }

    const added = join(generationRoot, "added.cjs");
    writeFileSync(added, "");
    const update = item("1.0.1", "d".repeat(64), "b".repeat(64));
    await runtime.sync([update]);
    expect(manager.size()).toBe(0);
    await runtime.activate(update, [{ kind: "hook", index: 0, digest: "b".repeat(64) }]);
    expect(manager.size()).toBe(1);
    expect(manager.hooksOfType("pre")[0]?.owner?.generationId).toBe(update.generationId);
    await runtime.deactivate(update.name);
    expect(manager.size()).toBe(0);
    unlinkSync(added);
  });

  it("reviews bare file operands from the virtual config root and refuses changed-file approval carry", async () => {
    const manager = new ScriptHookManager();
    const runtime = new AgentPluginHookRuntime(manager, wirePackageGenerations(manager), { trust: new PluginHookTrustStore(), dataDirForPackage: async () => dataDir });
    const operand = join(generationRoot, "bare-policy.cjs");
    writeFileSync(operand, "module.exports = 'reviewed';");
    const first = item("1.0.0", "7".repeat(64), "8".repeat(64));
    first.content.components.hooks[0].command.push("bare-policy.cjs", "plain-argument");
    await runtime.activate(first, [{ kind: "hook", index: 0, digest: "8".repeat(64) }]);
    const reviewed = manager.hooksOfType("pre")[0];
    if (!reviewed) throw new Error("approved hook was not published");
    expect(reviewed.configDir).toBe(realpathSync(generationRoot));
    expect(reviewed.fileDependencies).toContain(realpathSync(operand));
    expect(reviewed.command.slice(-2)).toEqual(["bare-policy.cjs", "plain-argument"]);
    expect(reviewed.validateTrust?.()).toBe(true);
    const approval = (await runtime.approvals(first.name))[0];
    if (!approval) throw new Error("reviewed hook approval was not recorded");

    writeFileSync(operand, "module.exports = 'changed';");
    expect(reviewed.validateTrust?.()).toBe(false);
    const denied = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read",
      input: {}, sessionId: "changed-hook", trustOrigin: "user-keyboard" });
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain(t("be_hooks.extensionFileChanged", { name: "review-plugin", file: "bare-policy.cjs" }));
    expect((await runtime.approvals(first.name))[0]).toMatchObject({ approved: false, recordDigest: null });
    writeFileSync(operand, "module.exports = 'reviewed';");
    expect(reviewed.validateTrust?.()).toBe(true);
    expect((await runtime.approvals(first.name))[0]).toMatchObject({ approved: true, recordDigest: approval.recordDigest });
    writeFileSync(operand, "module.exports = 'changed';");
    await runtime.activate({ ...first, version: "1.0.1", generationId: "9".repeat(64), content: { ...first.content, files: filesOf(generationRoot) } });
    expect(manager.size()).toBe(0);
    const changed = (await runtime.approvals(first.name))[0];
    if (!changed) throw new Error("changed hook approval was not prepared");
    expect(changed.approvalDigest).not.toBe(approval.approvalDigest);
    expect(changed.approved).toBe(false);
    await runtime.deactivate(first.name);
    unlinkSync(operand);
  });

  it("refuses an approved hook at its next start after any change of an installed file, also to a file its command does not name", async () => {
    const changes: Record<string, (folder: string) => void> = {
      "an edited file": (folder) => writeFileSync(join(folder, "lib", "shared.cjs"), "module.exports = 2;"),
      "an edit of the same length": (folder) => writeFileSync(join(folder, "lib", "shared.cjs"), "module.exports = 7;"),
      "a removed file": (folder) => unlinkSync(join(folder, "lib", "shared.cjs")),
      "a renamed file": (folder) => renameSync(join(folder, "lib", "shared.cjs"), join(folder, "lib", "other.cjs")),
      ...(process.platform === "win32" ? {} : {
        "a file swapped for a link to the same content": (folder: string) => {
          const elsewhere = join(root, "elsewhere.cjs");
          cpSync(join(folder, "lib", "shared.cjs"), elsewhere);
          unlinkSync(join(folder, "lib", "shared.cjs"));
          symlinkSync(elsewhere, join(folder, "lib", "shared.cjs"));
        },
        "a folder swapped for a link": (folder: string) => {
          renameSync(join(folder, "lib"), join(root, "lib-elsewhere"));
          symlinkSync(join(root, "lib-elsewhere"), join(folder, "lib"));
        },
      }),
    };
    for (const [name, change] of Object.entries(changes)) {
      const folder = join(root, "changing");
      mkdirSync(join(folder, "server"), { recursive: true });
      mkdirSync(join(folder, "lib"));
      writeFileSync(join(folder, "server", "hook.cjs"), HOOK_SOURCE);
      writeFileSync(join(folder, "lib", "shared.cjs"), "module.exports = 1;");
      const manager = new ScriptHookManager();
      const runtime = new AgentPluginHookRuntime(manager, wirePackageGenerations(manager), { trust: new PluginHookTrustStore(), dataDirForPackage: async () => dataDir });
      await runtime.activate(item("1.0.0", "a".repeat(64), "b".repeat(64), filesOf(folder), folder), [{ kind: "hook", index: 0, digest: "b".repeat(64) }]);
      const [hook] = manager.hooksOfType("pre");
      expect(hook?.validateTrust?.(), name).toBe(true);
      expect(hook?.validateTrust?.(), name).toBe(true);
      change(folder);
      const denied = await manager.runPreToolUse({ toolName: "read_file", source: "builtin", category: "read", input: {}, sessionId: "changed", trustOrigin: "user-keyboard" });
      expect(denied, name).toMatchObject({ decision: "deny", reason: expect.stringContaining(t("be_hooks.extensionFileChanged", { name: "review-plugin", file: "lib/shared.cjs" })) });
      expect((await runtime.approvals("review-plugin"))[0], name).toMatchObject({ approved: false });
      await runtime.deactivate("review-plugin");
      for (const left of ["changing", "elsewhere.cjs", "lib-elsewhere"]) rmSync(join(root, left), { recursive: true, force: true });
    }
  });

  it("keeps the approval when something is added to the installed folder, names it at each start, and never makes it a part of what is approved", async () => {
    const folder = join(root, "growing");
    mkdirSync(join(folder, "server"), { recursive: true });
    writeFileSync(join(folder, "server", "hook.cjs"), HOOK_SOURCE);
    const installed = item("1.0.0", "a".repeat(64), "b".repeat(64), filesOf(folder), folder);
    const manager = new ScriptHookManager();
    const runtime = new AgentPluginHookRuntime(manager, wirePackageGenerations(manager), { trust: new PluginHookTrustStore(), dataDirForPackage: async () => dataDir });
    const consent = [{ kind: "hook" as const, index: 0, digest: "b".repeat(64) }];
    await runtime.activate(installed, consent);
    const state = async () => ({ holds: manager.hooksOfType("pre")[0]?.validateTrust?.(), added: manager.hooksOfType("pre")[0]?.unreviewedFile?.(),
      approved: (await runtime.approvals("review-plugin"))[0]?.approved });
    expect(await state()).toEqual({ holds: true, added: undefined, approved: true });
    mkdirSync(join(folder, "server", "__pycache__"));
    expect(await state()).toEqual({ holds: true, added: "server/__pycache__", approved: true });
    rmSync(join(folder, "server", "__pycache__"), { recursive: true });
    writeFileSync(join(folder, "log.txt"), "one");
    expect(await state()).toEqual({ holds: true, added: "log.txt", approved: true });
    await runtime.activate(installed, consent);
    writeFileSync(join(folder, "log.txt"), "one and two");
    expect(await state()).toEqual({ holds: true, added: "log.txt", approved: true });
    // The approval covers the approved bytes: nothing starts while a file differs, and the approval counts again once it is put back.
    writeFileSync(join(folder, "server", "hook.cjs"), "process.exit(1)");
    expect(await state()).toMatchObject({ holds: false, approved: false });
    writeFileSync(join(folder, "server", "hook.cjs"), HOOK_SOURCE);
    expect(await state()).toEqual({ holds: true, added: "log.txt", approved: true });
    await runtime.deactivate("review-plugin");
    rmSync(folder, { recursive: true });
  });

  it("carries a hook's approval to an update with unchanged bytes, not to one whose hook changed, and retires the old one after it drains", async () => {
    const manager = new ScriptHookManager();
    const generations = wirePackageGenerations(manager);
    const trust = new PluginHookTrustStore();
    const runtime = new AgentPluginHookRuntime(manager, generations, { trust, dataDirForPackage: async () => dataDir });
    const first = item("1.0.0", "a".repeat(64), "b".repeat(64), hookFile(HOOK_SOURCE));
    await runtime.activate(first, [{ kind: "hook", index: 0, digest: "b".repeat(64) }]);
    expect(manager.size()).toBe(1);
    const firstActivation = manager.hooksOfType("pre")[0]!.owner!.activationId!;
    const running = await generations.acquireExact("agent-plugin/review-plugin", firstActivation);
    expect(runtime.hasCallsInFlight("review-plugin")).toBe(true);

    const { retired } = await runtime.activate(item("1.0.1", "d".repeat(64), "b".repeat(64), hookFile(HOOK_SOURCE)));
    expect(manager.size()).toBe(1);
    expect(manager.hooksOfType("pre")[0]!.owner).toMatchObject({ pluginVersion: "1.0.1", generationId: "d".repeat(64) });
    await expect(generations.acquireExact("agent-plugin/review-plugin", firstActivation)).rejects.toThrow(/is not active/u);
    let settled = false;
    void retired.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    running.release();
    running.release();
    await retired;

    await runtime.activate(item("1.0.2", "e".repeat(64), "b".repeat(64), hookFile("process.exit(1)")));
    expect(manager.size()).toBe(0);
    await runtime.deactivate("review-plugin");
  });
});
