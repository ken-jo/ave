// Runs the machine's own node and bun inside the real container, named bare by an approved local extension's hook.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture, testRunHome } from "../../__tests__/support/ave-home-privacy.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { openMxcMachineFixture } from "../../__tests__/support/mxc-machine-fixture.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { planWindowsSandbox } from "../../boot/steps/windows-sandbox-plan.js";
import { runOneHookScript } from "../../hooks/script-hook-runner.js";
import type { LocalExecutionAuthority } from "../../marketplace/content/service.js";
import { configureHostResources } from "../../main/host-resources.js";
import { _resetAveHomePrivacyForTest } from "../../shared/ave-home.js";
import { findHostProgram } from "../../shared/host-program-path.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { startEgressRelayService, stopEgressRelayService } from "../egress-relay/relay.js";
import { setExtensionStartAsker, type ExtensionStartAsker } from "../extension-start-consent.js";
import { assertMxcHolderRuntime, spawnMxcExtensionProcess } from "../mxc-extension-process.js";
import { establishMxcRuntimeRoot } from "../mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity } from "../mxc-windows.js";
import { __resetWindowsSandboxSubstrateForTest, setWindowsSandboxSubstrate } from "../sandbox-capability.js";
import { registerSavedWriteFolderSource } from "../saved-write-folders.js";
import { publishWindowsExtensionBootLauncher } from "../windows-extension-start-integrity.js";

vi.unmock("../../shared/windows-boot-path-facts.js");
vi.mock("../mxc-extension-process.js", { spy: true });

const HOOK = `
const { readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [folder] = process.argv.slice(2);
// Consume the hook request before replying. Fast runtimes can otherwise exit before the supervised write.
const request = JSON.parse(readFileSync(0, "utf8"));
const denied = (action) => { try { action(); return false; } catch (error) { return ["EPERM", "EACCES"].includes(error.code); } };
writeFileSync(join(process.env.PLUGIN_DATA, "result.json"), JSON.stringify({
  bun: typeof Bun !== "undefined",
  event: request.hook_event_name, tool: request.tool_name, session: request.session_id,
  nested: require("./lib/value.cjs"),
  sourceWrite: denied(() => writeFileSync(join(__dirname, "lib", "value.cjs"), "x")),
  library: readFileSync(join(folder, "library.txt"), "utf8"),
  config: denied(() => readFileSync(join(folder, "etc", "npmrc"))),
  userConfig: denied(() => readFileSync(join(folder, ".npmrc"))),
  sibling: denied(() => readFileSync(join(dirname(folder), "sibling.txt"))),
  create: denied(() => writeFileSync(join(folder, "new.txt"), "x")),
  replace: denied(() => writeFileSync(join(folder, "library.txt"), "x")),
}));
console.log(JSON.stringify({ action: "allow", reason: "contained" }));
`;

it.runIf(process.platform === "win32" && process.arch === "x64").for(["node", "bun"] as const)(
  "runs %s from PATH inside the container for an unattended local hook",
  { timeout: 180_000 },
  async (name, context) => {
    if (!process.env.AVE_TEST_MXC_MACHINE_FIXTURE) {
      context.skip("Requires an admin-provisioned machine fixture unavailable in local runs and CI");
      return;
    }
    const program = findHostProgram(name);
    if (program === null) {
      context.skip(`${name} is not on this machine's PATH`);
      return;
    }
    const sourceResources = { resourcePath: join(process.cwd(), "resources"), isPackaged: false };
    configureHostResources(sourceResources);
    const mxc = await requireMxcCapability(context.skip);
    const executable = process.execPath;
    const fixture = await openMxcMachineFixture("Ave-Path-Runtime-", executable);
    const root = realpathSync.native(mkdtempSync(join(testRunHome(), "path-runtime-")));
    // Beside the temp folder: a program folder inside it, or inside this checkout, never qualifies.
    const tools = realpathSync.native(mkdtempSync(join(dirname(tmpdir()), "ave-path-runtime-")));
    const start = vi.mocked(spawnMxcExtensionProcess);
    start.mockClear();
    let relayStarted = false;
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async () => new Map());
    try {
      const [home, local, workspace] = ["home", "local", "project"].map(part => join(root, part)) as [string, string, string];
      for (const directory of [home, local, workspace]) mkdirSync(directory);
      vi.stubEnv("AVE_HOME", home);
      vi.stubEnv("LOCALAPPDATA", local);
      const generationId = "a".repeat(64);
      const own = join(home, "runtime", "local-generations", generationId, "component-0");
      const data = join(home, "agent-plugin-data", "local-example");
      for (const directory of [own, data]) mkdirSync(directory, { recursive: true });
      protectAveHomeFixture(home);
      protectAveHomeFixture(join(home, "runtime"));
      await initializeAveHomeFixture(home);
      const entry = join(own, "hook.cjs");
      writeFileSync(entry, HOOK);
      const nested = join(own, "lib", "value.cjs");
      mkdirSync(dirname(nested));
      writeFileSync(nested, "module.exports = 42;");

      const version = join(tools, "versions", "current-build");
      mkdirSync(join(version, "etc"), { recursive: true });
      copyFileSync(realpathSync.native(program), join(version, `${name}.exe`));
      writeFileSync(join(version, "library.txt"), "library");
      for (const file of [".npmrc", join("etc", "npmrc")]) writeFileSync(join(version, file), "registry=https://registry.example.test/\n");
      writeFileSync(join(dirname(version), "sibling.txt"), "sibling");
      const link = join(tools, "current");
      symlinkSync(version, link, "junction");
      vi.stubEnv("PATH", link);

      establishMxcRuntimeRoot();
      process.execPath = fixture.executable;
      configureHostResources({ resourcePath: fixture.resources, isPackaged: true });
      vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(fixture.resources));
      const identity = getHostWxcExecIdentity();
      assertHostWxcExecPin(identity);
      publishWindowsExtensionBootLauncher(identity);
      await assertMxcHolderRuntime();
      setWindowsSandboxSubstrate(planWindowsSandbox({
        shellRequested: false, workerRequested: true, mxc, extensionMxc: { state: "available" }, windowsBuild: null,
      }).substrate);
      startEgressRelayService({ ask: async () => false });
      relayStarted = true;
      registerSavedWriteFolderSource(async () => []);
      setExtensionStartAsker({ ask, notify: () => {} });

      const localExecution = { sourceId: "sample", source: "linked", scope: "profile", launchReason: "component-approval",
        componentLaunchEvidence: () => ({ componentFiles: [entry, nested] }),
        signal: new AbortController().signal, assertStart: () => {}, isCurrent: () => true } as unknown as LocalExecutionAuthority;
      const result = await turnExtensionPolicyContext.run({ allowExternalHooks: true, headless: true, unattendedStage: true }, () => runOneHookScript({
        id: "local:pre", hookType: "pre", command: [name, entry, version], hookPath: entry, configDir: own, source: "config",
        pluginOwner: { pluginId: "local-example", pluginVersion: "1.0.0", activationId: "a", generationId, localId: "0", fingerprint: "fixture", localExecution },
        confinement: { kind: "bundled", pluginId: "local-example", dataDir: data, generationRoot: own },
        isPluginActivationCurrent: () => true,
      }, {
        hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: {}, sessionId: "fixture", trustOrigin: "user-keyboard",
      }, { cwd: workspace }));

      expect(result).toMatchObject({ decision: "allow", reason: "contained", exitCode: 0 });
      expect(start).toHaveBeenCalledOnce();
      expect(start.mock.calls[0]?.[1].pathRuntimeImage).toBe(join(version, `${name}.exe`));
      expect(ask).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(join(data, "result.json"), "utf8"))).toEqual({
        event: "PreToolUse", tool: "fs_write", session: "fixture",
        bun: name === "bun", nested: 42, sourceWrite: true, library: "library", config: true, userConfig: true, sibling: true, create: true, replace: true,
      });
      expect(existsSync(join(version, "new.txt"))).toBe(false);
      expect(readFileSync(nested, "utf8")).toBe("module.exports = 42;");
    } finally {
      setExtensionStartAsker(undefined);
      if (relayStarted) await stopEgressRelayService();
      process.execPath = executable;
      _resetAveHomePrivacyForTest();
      configureHostResources(sourceResources);
      publishWindowsExtensionBootLauncher(undefined);
      __resetWindowsSandboxSubstrateForTest();
      start.mockClear();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      fixture.dispose();
      rmSync(tools, { recursive: true, force: true });
      await cleanupTmpDir(root);
    }
  },
);
