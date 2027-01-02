// The person's own hook in the Windows container: a made-up home and a made-up project, no network. The review, the
// admission, the runner, the folder policy and the container are real. Three things are replaced, because they need an
// installed app: the supervisor process (a small runner hands the admitted request to the container), the pin of the start
// helper (a copy of the checkout's own helper) and the egress lease. The account's own home is out of the policy's view.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, inject, it, vi, type TestContext } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { wireHookSystem } from "../../boot/steps/hook-system-wiring.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { mxcSupervisorEnvironment, spawnMxcExtensionProcess, type OwnedMxcExtensionProcess } from "../../permissions/mxc-extension-process.js";
import { mxcRequestDigest } from "../../permissions/mxc-extension-protocol.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { assertHostWxcExecPin, getHostWxcExecIdentity } from "../../permissions/mxc-windows.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate,
} from "../../permissions/sandbox-capability.js";
import { publishWindowsExtensionBootLauncher } from "../../permissions/windows-extension-start-integrity.js";
import { _resetAveHomePrivacyForTest, aveHome } from "../../shared/ave-home.js";
import { resolveHostProgram } from "../../shared/host-program-path.js";
import * as policyHome from "../../shared/policy-home.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { createHookCommandAuthorizer } from "../hook-command-policy.js";
import { listRuntimeHookTrustState, reviewRuntimeHookTrust } from "../hook-source-controller.js";
import { hookDirLayout, writeJsonConfig } from "./test-helpers.js";

vi.unmock("../../shared/windows-boot-path-facts.js");

const helper = vi.hoisted(() => ({ path: "", sha256: "" }));
vi.mock("../../permissions/mxc-holder-bootstrap.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-holder-bootstrap.js")>(),
  resolveMxcHolderBootstrap: () => ({ ...helper }),
}));
vi.mock("../../permissions/egress-host-listener.js", async original => ({
  ...await original<typeof import("../../permissions/egress-host-listener.js")>(),
  openMxcEgressLease: vi.fn(async () => ({ url: "http://127.0.0.1:9", port: 9, close: async () => {} })),
}));
vi.mock("../../permissions/mxc-extension-process.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-extension-process.js")>(),
  spawnMxcExtensionProcess: vi.fn(),
}));

registerConfigurationOwner();

const MINUTE = 60_000;
const START_RECORD_BYTES = 12;
const bases: string[] = [];

/** Starts the request in the container and passes its streams and its exit code through unchanged. */
const RUNNER = `
(async () => {
  const sdk = await import("@microsoft/mxc-sdk/v1");
  const { pipeline } = await import("node:stream/promises");
  const request = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  const child = await sdk.spawn({ ...request, timeoutMs: 60000 });
  try {
    child.standardInput.on("error", () => {});
    process.stdin.pipe(child.standardInput);
    const [, , result] = await Promise.all([
      pipeline(child.standardOutput, process.stdout, { end: false }),
      pipeline(child.standardError, process.stderr, { end: false }),
      child.wait(),
    ]);
    process.exitCode = result.exitCode;
  } finally {
    child.dispose();
    process.stdin.destroy();
  }
})().catch(error => { process.stderr.write("runner: " + String(error && error.message)); process.exitCode = 70; });
`;

const startInContainer = (state: string): typeof spawnMxcExtensionProcess => async (request, options) => {
  options.beforeSpawn?.();
  const env = mxcSupervisorEnvironment({ SYSTEMROOT: windowsSystemRoot(), TEMP: tmpdir(), TMP: tmpdir() }, state);
  const file = join(state, "request.json");
  writeFileSync(file, JSON.stringify(request));
  const runner = spawn(process.execPath, ["-e", RUNNER, file], { env, stdio: "pipe", windowsHide: true });
  const stderr = new PassThrough(), stdout = new PassThrough();
  runner.stdout.pipe(stdout);
  const exited = new Promise<number>((done, failed) => {
    runner.once("error", failed);
    runner.once("close", code => done(code ?? -1));
  });
  // The helper reports the start before the hook writes anything; only then is the start handed to the runner.
  await new Promise<void>((started, failed) => {
    let head = Buffer.alloc(0), reported = false;
    runner.stderr.on("data", (chunk: Buffer) => {
      if (reported) { stderr.write(chunk); return; }
      head = Buffer.concat([head, chunk]);
      if (head.length < START_RECORD_BYTES || head.subarray(0, 8).toString("latin1") !== "AVEMXC01") return;
      reported = true;
      stderr.write(head.subarray(START_RECORD_BYTES));
      started();
    });
    runner.stderr.once("end", () => stderr.end());
    exited.then(code => failed(new Error(`The container did not start: ${code} ${head.toString("utf8")}`)), failed);
  });
  const owned: OwnedMxcExtensionProcess = {
    workerStatus: { state: "unknown" }, id: 1, stdin: runner.stdin, stdout, stderr,
    completion: exited.then(exitCode => ({ exitCode, timedOut: false })),
    diagnostics: { nodeVersion: "", nativeModules: [], nativeModuleCount: 0, nativeModulesTruncated: false, ownerHandle: "" },
    startEvidence: { requestDigest: mxcRequestDigest(request), evidence: {
      installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
      uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true,
    } },
    fenceInput: () => {},
    retryDisposal: () => owned.dispose(),
    dispose: async () => {
      if (runner.exitCode === null) runner.kill();
      await exited;
    },
  };
  options.onOwned?.(owned);
  return owned;
};

/** What the hook could do, from inside. It names no content: an opened file answers with its length. */
const HOOK = `
const { readFileSync, readdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk)).on("end", () => {
  const { toolName } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const attempt = action => { try { return "done " + action(); } catch (error) { return error.code; } };
  const beside = JSON.parse(readFileSync(join(__dirname, "beside.json"), "utf8"));
  writeFileSync(join(beside.project, "ran.txt"), toolName);
  if (toolName === "refused_tool") { process.stderr.write("made-up refusal"); process.exitCode = 2; return; }
  process.stdout.write(JSON.stringify({ action: "allow", reason: JSON.stringify({
    beside: beside.word,
    projectFile: attempt(() => readFileSync(join(beside.project, "open.txt")).length),
    secret: attempt(() => readFileSync(join(beside.home, "secrets", "made-up.json")).length),
    otherFile: attempt(() => readFileSync(join(beside.home, "made-up-other.txt")).length),
    homeList: attempt(() => readdirSync(beside.home).length),
    ownFolderWrite: attempt(() => writeFileSync(join(__dirname, "new.txt"), "x")),
  }) }));
});
`;

/** Isolation on, and the home's hook reviewed through the manager that runs it. */
async function reviewedHook(skip: TestContext["skip"]) {
  // Without an explicit root the made-up home would lie below the account's own home.
  expect(inject("explicitTestTmpRoot"), "Set AVE_TEST_TMP_ROOT to a folder outside the account's home").not.toBeNull();
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const started = await requireMxcCapability(skip);
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-hook-start-")));
  bases.push(base);
  const project = join(base, "project"), state = join(base, "state"), home = realpathSync.native(aveHome());
  for (const directory of [project, state]) mkdirSync(directory);
  writeFileSync(join(project, "open.txt"), "made-up open content");
  vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);

  helper.path = join(base, "resources", "windows-job", process.arch, "ave-job.exe");
  mkdirSync(dirname(helper.path), { recursive: true });
  copyFileSync(resolve("resources", "windows-job", process.arch, "ave-job.exe"), helper.path);
  helper.sha256 = createHash("sha256").update(readFileSync(helper.path)).digest("hex");

  establishMxcRuntimeRoot();
  establishMxcSandboxHomesParent();
  const launcher = getHostWxcExecIdentity();
  assertHostWxcExecPin(launcher);
  publishWindowsExtensionBootLauncher(launcher);
  protectAveHomeFixture(home);
  await initializeAveHomeFixture(home);
  await osSandbox.initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
  const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
  setWindowsSandboxSubstrate(substrate, mxcShellCapability(), undefined, undefined, true);
  setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
  setShellSandboxRequestedAtBoot(true);
  expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "os-sandbox", substrate: "mxc" });

  const layout = hookDirLayout(home), script = join(layout.hooksDir, "check.cjs");
  // Both cases share the file's made-up home, and each reviews its hook anew.
  bases.push(layout.hooksDir);
  for (const directory of [layout.hooksDir, join(home, "secrets")]) mkdirSync(directory, { recursive: true });
  for (const file of [join(home, "secrets", "made-up.json"), join(home, "made-up-other.txt")]) {
    writeFileSync(file, "made-up closed content");
    expect(readFileSync(file, "utf8")).toBe("made-up closed content");
  }
  writeFileSync(script, HOOK);
  writeJsonConfig(join(layout.hooksDir, "beside.json"), { word: "made-up word", project, home });
  const node = realpathSync.native(process.env.AVE_TEST_NODE_EXEC_PATH ?? resolveHostProgram("node"));
  writeJsonConfig(join(layout.hooksDir, "hooks.json"), { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: [node, "./check.cjs"] }] }] } });

  const start = vi.mocked(spawnMxcExtensionProcess).mockReset().mockImplementation(startInContainer(state));
  const { manager } = await wireHookSystem({
    ...layout,
    policy: { allowManagedHooksOnly: false, allowedHttpHookUrls: [], httpHookAllowedEnvVars: [], managedHooks: [] },
    authorizeCommand: createHookCommandAuthorizer({
      permissionManager: new PermissionManager(join(base, "permissions.json")),
      approvalGate: { requestAndWait: answeringRequestAndWait(() => ({ choice: "allow-once" as const })) },
    }),
  });
  const [row] = listRuntimeHookTrustState(manager, project).disabled;
  if (!row) throw new Error("The new hook does not wait for its review");
  expect(await reviewRuntimeHookTrust(manager, { sourceId: "user", fileName: row.fileName, expectedSha256: row.sha256, action: "accept" }, project))
    .toMatchObject({ ok: true });
  const run = (toolName: string) => manager.runPreToolUse({
    toolName, source: "builtin", category: "read", input: {}, sessionId: "made-up-session", trustOrigin: "user-keyboard",
  }, { cwd: project });
  return { hooksDir: layout.hooksDir, project, run, script, start };
}

afterEach(async () => {
  vi.mocked(spawnMxcExtensionProcess).mockReset();
  vi.restoreAllMocks();
  await osSandbox.resetOsSandbox();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  publishWindowsExtensionBootLauncher(undefined);
  _resetAveHomePrivacyForTest();
  for (const base of bases.splice(0)) await cleanupTmpDir(base);
});

describe.runIf(process.platform === "win32")("the person's own hook in the Windows container", () => {
  it("starts from the home's hooks folder, reads beside itself and nothing else of the home, and its answer counts", { timeout: 4 * MINUTE }, async ({ skip }) => {
    const { hooksDir, project, run, start } = await reviewedHook(skip);

    const allowed = await run("allowed_tool");
    expect(allowed.decision, allowed.reason).toBe("allow");
    expect(allowed.results).toHaveLength(1);
    expect(allowed.results[0]).toMatchObject({ decision: "allow", exitCode: 0 });
    const answer = JSON.parse(allowed.results[0]?.rawStdout ?? "") as { reason: string };
    const closed = expect.stringMatching(/^(?:EPERM|EACCES)$/u);
    expect(JSON.parse(answer.reason)).toEqual({
      beside: "made-up word", projectFile: `done ${"made-up open content".length}`,
      secret: closed, otherFile: closed, homeList: closed, ownFolderWrite: closed,
    });
    expect(readFileSync(join(project, "ran.txt"), "utf8")).toBe("allowed_tool");
    expect(readdirSync(hooksDir)).not.toContain("new.txt");

    const refused = await run("refused_tool");
    expect(refused.decision).toBe("deny");
    expect(refused.results[0]).toMatchObject({ decision: "deny", exitCode: 2, blockFeedback: "made-up refusal" });
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("does not start a hook that changed after its review", { timeout: 4 * MINUTE }, async ({ skip }) => {
    const { project, run, script, start } = await reviewedHook(skip);
    const before = await run("allowed_tool");
    expect(before.decision, before.reason).toBe("allow");
    expect(start).toHaveBeenCalledTimes(1);

    writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(join(project, "changed.txt"))}, "x");\n${HOOK}`);
    const changed = await run("allowed_tool");
    // Refused as a hook that waits for its review, not as one that ran and said no.
    expect(changed).toMatchObject({ decision: "deny", unjudged: true, results: [] });
    expect(start).toHaveBeenCalledTimes(1);
    expect(existsSync(join(project, "changed.txt"))).toBe(false);
  });
});
