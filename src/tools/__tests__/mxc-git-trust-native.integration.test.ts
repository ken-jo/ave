import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { registerMxcShellLaunchAdmissionFixture } from "../../__tests__/support/mxc-shell-launch-admission.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { prepareOwnedMxcShellLaunch } from "../../__tests__/support/contained-shell-launch.js";
import { configureHostResources } from "../../main/host-resources.js";
import { openEgressInvocation } from "../../permissions/egress-invocations.js";
import { powerShellMxcCommandLine } from "../../permissions/mxc-windows.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { buildMandatorySandboxWritePolicy } from "../../permissions/sandbox-write-policy.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { holdWindowsDirectory, readWindowsDacls } from "../../shared/windows-path-facts.js";
import { win32SystemBinary, windowsSystemRoot } from "../../shared/windows-system-path.js";

// Native policy only: the command reaches the container without argument analysis, so a refusal here is the container's.
describe.runIf(process.platform === "win32")("contained access to a trusted parent repository", () => {
  registerMxcShellLaunchAdmissionFixture();

  it("refuses a contained owner change on the trusted parent and its marker", {
    timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs,
  }, async (testContext) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    await requireMxcCapability(testContext.skip);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-git-trust-native-")));
    const parent = join(root, "parent");
    const project = join(parent, "project");
    const marker = join(parent, ".git");
    // The fixture user gets WRITE_OWNER on everything below the root, so only the container can refuse an owner change.
    const user = readWindowsDacls([root])[0]?.currentUserSid;
    execFileSync(win32SystemBinary("icacls.exe"), [root, "/grant", `*${user}:(OI)(CI)F`, "/q"], { stdio: "ignore" });
    mkdirSync(project, { recursive: true });
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(root, "policy-home")]);
    try {
      const git = execFileSync(win32SystemBinary("where.exe"), ["git.exe"], { encoding: "utf8" }).trim().split(/\r?\n/u)[0] ?? "git.exe";
      const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig") };
      execFileSync(git, ["init", "--quiet", parent], { env: gitEnv });
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const descriptors = () => {
        const [row] = readWindowsDacls([marker], { parent: true });
        return [row?.dacl, row?.parent];
      };
      const before = descriptors();
      expect(before.every(descriptor => typeof descriptor?.owner === "string")).toBe(true);
      const invocation = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
        context: { sessionId: undefined, workspaceRoot: project, approvalSurface: "unavailable" } });
      const policy = buildMandatorySandboxWritePolicy([project]);
      const localMarker = join(project, ".git");
      // The trust entry needs a job keeper that takes the pins; a real held working directory supplies it.
      const hold = await holdWindowsDirectory(project);
      expect(hold?.keepJobPins).toBeDefined();
      // Each target gets the same owner-only change to the token user, which needs WRITE_OWNER on the object; the folder the
      // command creates in its writable project is the control.
      const command = [
        "$me = '*' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        "New-Item -ItemType Directory -Path ordinary | Out-Null",
        "\"STEP trust=$env:GIT_CONFIG_COUNT\"",
        "foreach ($target in @('ordinary', '..', '..\\.git')) { & icacls.exe $target /setowner $me /q 2>&1 | Out-Null; \"STEP $target=$LASTEXITCODE\" }",
      ].join("; ");
      const launch = await prepareOwnedMxcShellLaunch({
        egressToken: invocation.token, commandLine: powerShellMxcCommandLine(windowsSystemRoot(), command, project), cwd: project,
        filesystem: { allowRead: [windowsSystemRoot(), dirname(dirname(git)), parent], allowWrite: policy.allowWrite,
          denyRead: [], denyWrite: [...policy.denyWrite.map(entry => typeof entry === "string" ? entry : entry.path), localMarker],
          requiredWriteDenies: policy.windowsRequiredWriteDenies },
        gitDiscovery: { project, vacantWriteDenies: [localMarker] },
        env: Object.fromEntries(Object.entries(gitEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync,
        ...(hold?.keepJobPins === undefined ? {} : { keepJobPins: hold.keepJobPins }),
      });
      let output = "";
      try {
        launch.activate();
        await new Promise<void>((settle, reject) => {
          const [executable, ...args] = launch.argv;
          const child = spawn(executable ?? "", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
          launch.bindChild(child);
          child.stdout.on("data", chunk => { output += String(chunk); });
          child.stderr.on("data", chunk => { output += String(chunk); });
          child.once("error", reject);
          child.once("close", () => settle());
        });
      } finally {
        await launch.release();
        invocation.release();
        await hold?.release();
      }
      expect(output).toMatch(/^STEP trust=1\s*$/mu);
      expect(output).toMatch(/^STEP ordinary=0\s*$/mu);
      // ERROR_ACCESS_DENIED for each protected target.
      for (const target of ["..", "..\\.git"]) expect(output, target).toContain(`STEP ${target}=5`);
      expect(descriptors()).toEqual(before);
    } finally {
      await resetOsSandbox();
      vi.restoreAllMocks();
      await cleanupTmpDir(root);
    }
  });
});
