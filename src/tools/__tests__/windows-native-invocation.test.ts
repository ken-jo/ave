import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve, win32 } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { BashAstValidator } from "../../main/bash-ast-validator.js";
import { configureHostResources } from "../../main/host-resources.js";
import { resolveWindowsJobLauncher } from "../../main/windows-job-launcher.js";
import * as pathHelper from "../../main/windows-path-kind-launcher.js";
import { getCachedBashInterpreter, prepareWindowsBashAtBoot } from "../../lib/shell-resolver.js";
import { buildHostShellExecutionPlan } from "../../permissions/host-shell-execution-plan.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { proveLocalShellExecutable } from "../../permissions/rules/windows-shell-executable.js";
import { inspectShellPermissionPaths } from "../../permissions/rules/literal-shell-inspection.js";
import { inspectPowerShellPermissionPaths } from "../../permissions/rules/powershell-exfiltration.js";
import { assertWindowsNativeInvocationCurrent, holdWindowsNativeInvocation, prepareWindowsNativeInvocation } from "../../permissions/windows-native-invocation.js";
import { disposePreparedShellInvocation, prepareShellInvocation, preparedShellCommand, preparedShellFacts } from "../prepared-shell-invocation.js";
import { normalizePowerShellAstSummary, powerShellAstParserFor } from "../powershell-ast.js";
import { spawnWithImageHold } from "../shell-image-hold.js";
import { findShellPathPolicyViolation } from "../shell-path-policy.js";
import { findPowerShellAstPathViolation } from "../shell-tools.js";

const vectors = [
  ["whoami.exe", "/groups"], ["whoami.exe", "/user"], ["whoami.exe", "/priv"], ["whoami.exe", "/ALL"],
  ["ipconfig.exe", "/all"], ["ipconfig.exe", "/displaydns"], ["tasklist.exe", "/v"],
  ["cmd.exe", "/D /C dir /B"],
] as const;

describe.skipIf(process.platform !== "win32")("verified Windows command operands", () => {
  let root: string;
  let cwd: string;
  let system: string;
  beforeAll(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    system = pathHelper.queryWindowsSystemDirectorySync();
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "native-command-")));
    cwd = join(root, "workspace");
    mkdirSync(cwd);
    prepareWindowsBashAtBoot();
  });
  afterAll(() => cleanupTmpDir(root));

  const capability = { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture",
    confines: { filesystem: true, process: true, network: true } } as const;
  const plan = (bash: boolean) => buildHostShellExecutionPlan({
    platform: "win32", requestedSandbox: true, shellSubstrate: "mxc", activeCapability: capability,
    ...(bash ? { bashInterpreter: getCachedBashInterpreter() } : {}),
  });
  const source = (name: string, args: string) => `${join(system, name).replaceAll("\\", "/")} ${args}`;

  it.each(["bash", "powershell", "ordinary"] as const)("scopes Windows image sharing at creation for %s", (route) => {
    const images = mkdtempSync(join(root, "images-"));
    const target = join(images, "whoami.exe");
    const interpreter = join(images, "interpreter.exe");
    writeFileSync(target, "target fixture");
    copyFileSync(resolveWindowsJobLauncher(), interpreter);
    const interpreterProof = proveLocalShellExecutable(interpreter, [cwd]);
    expect(interpreterProof).toBeDefined();
    const dialect = route === "bash" ? "bash" : "powershell";
    const command = `${target.replaceAll("\\", "/")} /groups`;
    const systemDirectory = vi.spyOn(pathHelper, "queryWindowsSystemDirectorySync").mockReturnValue(images);
    try {
      const proof = route === "ordinary" ? undefined : prepareWindowsNativeInvocation(command, cwd, dialect, [cwd]);
      if (route !== "ordinary") expect(proof).toBeDefined();
      const release = holdWindowsNativeInvocation(proof, command, cwd, dialect, interpreterProof);
      try {
        if (route === "ordinary") {
          expect(release).toBeUndefined();
          for (const path of [target, interpreter]) writeFileSync(path, "replacement");
        } else {
          expect(release).toBeDefined();
          for (const path of [target, interpreter]) {
            expect(() => writeFileSync(path, "replacement")).toThrow();
            expect(() => renameSync(path, `${path}.renamed`)).toThrow();
          }
          const child = spawnSync(interpreter, [], { windowsHide: true });
          expect(child.error).toBeUndefined();
          expect(child.pid).toBeGreaterThan(0);
        }
      } finally { release?.(); }
      for (const path of [target, interpreter]) renameSync(path, `${path}.renamed`);
    } finally { systemDirectory.mockRestore(); }
  });
  it.each(["exit", "spawn-throw", "spawn-error", "timeout", "kill", "abort", "failed-stop"] as const)(
    "releases both Windows image fixtures at child termination after %s", async (ending) => {
      const images = mkdtempSync(join(root, "image-lifetime-"));
      const target = join(images, "whoami.exe");
      const interpreter = join(images, "interpreter.exe");
      const paths = [target, interpreter];
      writeFileSync(target, "target fixture");
      copyFileSync(resolveWindowsJobLauncher(), interpreter);
      const interpreterProof = proveLocalShellExecutable(interpreter, [cwd]);
      const command = `${target.replaceAll("\\", "/")} /groups`;
      const systemDirectory = vi.spyOn(pathHelper, "queryWindowsSystemDirectorySync").mockReturnValue(images);
      const assertHeld = () => {
        for (const path of paths) expect(() => renameSync(path, `${path}.renamed`)).toThrow();
      };
      try {
        const proof = prepareWindowsNativeInvocation(command, cwd, "bash", [cwd]);
        expect(proof).toBeDefined();
        const release = holdWindowsNativeInvocation(proof, command, cwd, "bash", interpreterProof);
        if (ending === "spawn-throw") {
          expect(() => spawnWithImageHold(release, () => {
            assertHeld();
            throw new Error("Fixture spawn threw");
          })).toThrow("Fixture spawn threw");
        } else {
          const controller = new AbortController();
          const node = process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath;
          const child = spawnWithImageHold(release, () => spawn(
            ending === "spawn-error" ? join(images, "missing.exe") : node,
            ["-e", "process.stdin.resume()"],
            { windowsHide: true, signal: controller.signal, ...(ending === "timeout" ? { timeout: 1000 } : {}) },
          ));
          const onError = vi.fn();
          const terminated = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
            child.on("error", (error) => {
              onError(error);
              if (child.pid === undefined) resolve();
            });
          });
          try {
            assertHeld();
            if (ending === "kill") expect(child.kill()).toBe(true);
            if (ending === "abort") controller.abort();
            if (ending === "failed-stop") {
              // A failed kill reports an error while the child still owns its pipes.
              child.emit("error", new Error("Fixture stop failed"));
              await Promise.resolve();
              assertHeld();
            }
            if (ending === "exit" || ending === "failed-stop") child.stdin.end();
            await terminated;
            if (ending === "exit" || ending === "failed-stop") expect(child.exitCode).toBe(0);
            if (ending === "kill" || ending === "abort" || ending === "timeout") expect(child.signalCode).toBe("SIGTERM");
            if (ending === "spawn-error") expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "ENOENT" }));
            if (ending === "abort") expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "ABORT_ERR" }));
          } finally {
            if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill();
            await terminated;
          }
        }
        for (const path of paths) renameSync(path, `${path}.renamed`);
      } finally { systemDirectory.mockRestore(); }
    },
  );
  const ast = (command: string) => normalizePowerShellAstSummary(JSON.parse(execFileSync(
    join(system, "WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(powerShellAstParserFor(command), "utf16le").toString("base64")],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  )));

  it.each(vectors)("retains the host approval for %s %s", (name, args) => {
    const command = source(name, args);
    const launchPlan = plan(true);
    expect(launchPlan.fallbackReason).toBe("git-bash-host");
    const handle = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan: launchPlan });
    try {
      const facts = preparedShellFacts(handle);
      expect(facts.windowsNativeInvocation).toBeDefined();
      expect(preparedShellCommand(handle)).toMatchObject({
        shell: { cmd: expect.stringMatching(/\\usr\\bin\\bash\.exe$/iu) },
        argv: ["--noprofile", "--norc", "-c", command],
        environment: { MSYS2_ARG_CONV_EXCL: "*", MSYS_NO_PATHCONV: "1" },
      });
      expect(findShellPathPolicyViolation(command, cwd, cwd, [], false, facts)).toBeNull();
      expect(new BashAstValidator().validate("bash", { command }, { cwd, facts }).decision).toBe("allow");
      expect(inspectShellPermissionPaths(command, cwd, facts).unproven).toBeNull();
      const result = new PermissionManager(join(root, "permissions.json")).checkDetailed("bash", "builtin", "shell", undefined, {
        hostShellExecutionPlan: launchPlan, ruleSubject: { kind: "shell", dialect: "bash", cwd, command },
        windowsNativeInvocation: facts.windowsNativeInvocation, shellExecution: { runsSandboxed: false, environmentSnapshot: facts.environment },
      });
      expect(result.decision).toBe("ask");
      if (name === "cmd.exe") {
        writeFileSync(join(cwd, "visible-entry"), "");
        const launch = preparedShellCommand(handle);
        const listing = execFileSync(launch.shell.cmd, [...launch.argv], { cwd, env: launch.environment, encoding: "utf8" });
        expect(listing.split(/\r?\n/u)).toContain("visible-entry");
      }
    } finally { disposePreparedShellInvocation(handle); }
  });

  it.each(vectors)("preserves containment for PowerShell %s %s", (name, args) => {
    const command = source(name, args);
    const launchPlan = plan(false);
    expect(launchPlan).toMatchObject({ mode: "os-sandbox", substrate: "mxc" });
    const proof = prepareWindowsNativeInvocation(command, cwd, "powershell", [cwd]);
    expect(proof).toBeDefined();
    expect(findPowerShellAstPathViolation(ast(command), cwd, cwd, [], false, command, undefined, undefined, proof)).toBeNull();
    const paths = inspectPowerShellPermissionPaths(command, cwd, {}, undefined, { windowsNativeInvocation: proof }).paths;
    expect(paths).toHaveLength(name === "cmd.exe" ? 2 : 1);
    expect(paths.every(path => path.effect === "read")).toBe(true);
    const result = new PermissionManager(join(root, "permissions.json")).checkDetailed("powershell", "builtin", "shell", undefined, {
      hostShellExecutionPlan: launchPlan, ruleSubject: { kind: "shell", dialect: "powershell", cwd, command },
      windowsNativeInvocation: proof, shellExecution: { runsSandboxed: true },
    });
    expect(result.pipelineRequest?.shell?.sandboxed).toBe(true);
  });

  it.each(["/groups /user", "/unknown", "/gro", "'/groups'", "$groups", "/groups/file"])(
    "uses normal path analysis and conversion for %s", (args) => {
      const command = source("whoami.exe", args);
      const handle = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan: plan(true) });
      try {
        const facts = preparedShellFacts(handle);
        expect(facts.windowsNativeInvocation).toBeUndefined();
        expect(facts.environment.MSYS2_ARG_CONV_EXCL).toBeUndefined();
        expect(facts.environment.MSYS_NO_PATHCONV).toBeUndefined();
        expect(findShellPathPolicyViolation(command, cwd, cwd, [system], true, facts)).not.toBeNull();
      } finally { disposePreparedShellInvocation(handle); }
    },
  );

  it("keeps path analysis for a directory operand after the fixed cmd body", () => {
    const command = source("cmd.exe", "/d /c dir /b /groups");
    expect(prepareWindowsNativeInvocation(source("cmd.exe", "/d /c DIR /b"), cwd, "powershell", [cwd])).toBeUndefined();
    expect(prepareWindowsNativeInvocation(command, cwd, "powershell", [cwd])).toBeUndefined();
    expect(findPowerShellAstPathViolation(ast(command), cwd, cwd, [], true, command)).toMatchObject({ kind: "sandbox-boundary" });
  });

  it("keeps ordinary executable resolution and conversion", () => {
    const shadow = join(cwd, "whoami.exe");
    writeFileSync(shadow, "fixture");
    for (const command of ["whoami /groups", `${shadow.replaceAll("\\", "/")} /groups`]) {
      const handle = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan: plan(true) });
      try {
        const { shell, environment } = preparedShellCommand(handle);
        expect(environment.MSYS2_ARG_CONV_EXCL).toBeUndefined();
        expect(environment.MSYS_NO_PATHCONV).toBeUndefined();
        const resolved = execFileSync(shell.cmd, ["-c", "command -v whoami"], { cwd, env: environment, encoding: "utf8" });
        expect(resolved.trim()).toMatch(/^\/usr\/bin\/whoami(?:\.exe)?$/u);
        expect(findShellPathPolicyViolation(command, cwd, cwd, [], true, preparedShellFacts(handle))).not.toBeNull();
      } finally { disposePreparedShellInvocation(handle); }
    }
  });

  it("checks PowerShell bare dir and an existing groups directory as paths", () => {
    expect(findPowerShellAstPathViolation(ast("dir /b"), cwd, cwd, [], true, "dir /b")).toMatchObject({ kind: "sandbox-boundary" });
    const groups = join(root, "groups");
    mkdirSync(groups);
    const command = `Get-Item ${groups.replaceAll("\\", "/")}`;
    expect(findPowerShellAstPathViolation(ast(command), cwd, cwd, [], true, command)).toMatchObject({ kind: "sandbox-boundary", path: groups });
  });

  it("preserves a slash switch in the native child's argv only for the owned launch", () => {
    const fixtureSystem = join(root, "fixture-system");
    mkdirSync(fixtureSystem);
    const probe = join(fixtureSystem, "whoami.exe");
    const program = 'public static class Argv { public static void Main(string[] args) { System.Console.WriteLine(args[0]); } }';
    const compiler = `Add-Type -TypeDefinition '${program}' -OutputType ConsoleApplication -OutputAssembly '${probe.replaceAll("'", "''")}'`;
    execFileSync(join(system, "WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(compiler, "utf16le").toString("base64")],
      { cwd, stdio: "pipe" });
    const query = vi.spyOn(pathHelper, "queryWindowsSystemDirectorySync").mockReturnValue(fixtureSystem);
    const target = probe.replaceAll("\\", "/");
    const observed = (command: string, owned: boolean) => {
      const handle = prepareShellInvocation({ command, executionCwd: cwd, resolvedCwd: cwd, plan: plan(true) });
      try {
        expect(preparedShellFacts(handle).windowsNativeInvocation !== undefined).toBe(owned);
        const launch = preparedShellCommand(handle);
        return execFileSync(launch.shell.cmd, [...launch.argv], { cwd, env: launch.environment, encoding: "utf8" }).trim();
      } finally { disposePreparedShellInvocation(handle); }
    };
    try {
      expect(observed(`${target} /groups`, true)).toBe("/groups");
      const ordinary = observed(`${target} '/groups'`, false).replaceAll("\\", "/");
      expect(win32.isAbsolute(ordinary)).toBe(true);
      expect(ordinary).toMatch(/^[A-Z]:\/.+\/groups$/iu);
    } finally { query.mockRestore(); }
  });

  it("checks slash groups against the current drive root", () => {
    const command = "Get-Item /groups";
    expect(findPowerShellAstPathViolation(ast(command), cwd, cwd, [], true, command))
      .toMatchObject({ kind: "sandbox-boundary", path: join(parse(cwd).root, "groups") });
  });

  it("rejects an interpreter that would have a redirected system directory", () => {
    const path = join(root, "win32-interpreter.exe");
    const image = Buffer.alloc(90);
    image.writeUInt16LE(0x5a4d);
    image.writeUInt32LE(64, 0x3c);
    image.writeUInt32LE(0x00004550, 64);
    image.writeUInt16LE(0x014c, 68);
    image.writeUInt16LE(0x10b, 88);
    writeFileSync(path, image);
    expect(proveLocalShellExecutable(path, [cwd])).toBeDefined();
    expect(proveLocalShellExecutable(path, [cwd], { require64Bit: true })).toBeUndefined();
  });

  it("refuses a changed system directory before launch", () => {
    const command = source("whoami.exe", "/groups");
    const proof = prepareWindowsNativeInvocation(command, cwd, "bash", [cwd]);
    if (proof === undefined) throw new Error("Expected a pinned image");
    const query = vi.spyOn(pathHelper, "queryWindowsSystemDirectorySync").mockReturnValue(root);
    try {
      expect(() => assertWindowsNativeInvocationCurrent(proof, command, cwd, "bash")).toThrow(/changed before launch/u);
    } finally { query.mockRestore(); }
  });
});
