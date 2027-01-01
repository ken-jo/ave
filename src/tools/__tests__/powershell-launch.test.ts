vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const profileFactory = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../permissions/sandbox-process-home.js", () => ({ createSandboxProcessHome: profileFactory.create }));

import { POWERSHELL_EGRESS_PROXY_PRELUDE, POWERSHELL_HOST_MODULE_PRELUDE, POWERSHELL_MODULE_PRELUDE, preparePowerShellLaunch, retainPowerShellLaunchUntilExit } from "../powershell-launch.js";
import { openInvocationProxyListener, type InvocationProxyListener } from "../../permissions/egress-invocation-listener.js";
import type { SandboxProcessHome } from "../../permissions/sandbox-process-home.js";
import { WIN32_POWERSHELL_UTF8_CONSOLE } from "../../shared/powershell-startup-policy.js";

const originalPlatform = process.platform;
const profiles: SandboxProcessHome[] = [];

function newProfile(): SandboxProcessHome {
  const path = mkdtempSync(join(tmpdir(), "shell-launch-profile-"));
  const profile = { path, env: { HOME: path, XDG_CONFIG_HOME: join(path, "old-config") }, cleanup: vi.fn(() => rmSync(path, { recursive: true, force: true })) };
  profiles.push(profile);
  return profile;
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
  profileFactory.create.mockReset();
  profileFactory.create.mockImplementation(newProfile);
});

afterEach(() => {
  Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform });
  for (const profile of profiles.splice(0)) profile.cleanup();
});

describe("controlled shell startup", () => {
  it("retains live-child configuration after an operation error until close", () => {
    const plan = preparePowerShellLaunch("Get-Date", {});
    const child = new ChildProcess();
    Object.assign(child, { pid: MADE_UP_PID, exitCode: null, signalCode: null });
    retainPowerShellLaunchUntilExit(plan, child);
    child.emit("error", new Error("signal operation refused"));
    expect(existsSync(plan.args[4]!)).toBe(true);
    expect(profiles[0]!.cleanup).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    expect(existsSync(plan.args[4]!)).toBe(false);
    expect(profiles[0]!.cleanup).toHaveBeenCalledTimes(1);
  });

  it("cleans configuration when spawn has no child and tolerates repeated terminal events", () => {
    const plan = preparePowerShellLaunch("Get-Date", {});
    const child = new ChildProcess();
    expect(child.pid).toBeUndefined();
    retainPowerShellLaunchUntilExit(plan, child);
    child.emit("error", new Error("spawn failed"));
    child.emit("error", new Error("spawn failed again"));
    child.emit("close", -1, null);
    expect(existsSync(plan.args[4]!)).toBe(false);
    expect(profiles[0]!.cleanup).toHaveBeenCalledTimes(1);
  });

  it.each([
    { exitCode: 0, signalCode: null },
    { exitCode: null, signalCode: "SIGTERM" },
  ] as const)("cleans on an error after definite termination: $exitCode/$signalCode", (termination) => {
    const plan = preparePowerShellLaunch("Get-Date", {});
    const child = new ChildProcess();
    Object.assign(child, { pid: MADE_UP_PID, ...termination });
    retainPowerShellLaunchUntilExit(plan, child);
    child.emit("error", new Error("operation after termination"));
    expect(existsSync(plan.args[4]!)).toBe(false);
    child.emit("close", termination.exitCode, termination.signalCode);
    expect(profiles[0]!.cleanup).toHaveBeenCalledTimes(1);
  });

  it("does not confuse unavailable termination observations with an exit", () => {
    const plan = preparePowerShellLaunch("Get-Date", {});
    const child = new ChildProcess();
    Object.assign(child, { pid: MADE_UP_PID, exitCode: undefined, signalCode: undefined });
    retainPowerShellLaunchUntilExit(plan, child);
    child.emit("error", new Error("operation failed before exit"));
    expect(profiles[0]!.cleanup).not.toHaveBeenCalled();
    child.emit("close", null, "SIGTERM");
    expect(profiles[0]!.cleanup).toHaveBeenCalledTimes(1);
  });

  it("isolates both configuration scopes while retaining the caller home", () => {
    const callerHome = join(tmpdir(), "caller-home");
    const baseEnv = { HOME: callerHome, XDG_CONFIG_HOME: join(callerHome, "untrusted"), PSModulePath: "untrusted-modules", psMODULEpath: "other-modules", PATH: "runtime-path" };
    const plan = preparePowerShellLaunch("Write-Output ready", baseEnv);
    expect(plan.args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-SettingsFile"]);
    const settings = plan.args[4]!;
    expect(readFileSync(settings, "utf8")).toBe("{}\n");
    expect(plan.env.HOME).toBe(callerHome);
    expect(plan.env.PATH).toBe("runtime-path");
    expect(plan.env.XDG_CONFIG_HOME).toBe(dirname(settings));
    expect(plan.env.XDG_CONFIG_HOME).not.toBe(baseEnv.XDG_CONFIG_HOME);
    expect(plan.env.PSModulePath).toBe(join(dirname(settings), "modules"));
    expect(plan.env).not.toHaveProperty("psMODULEpath");
    expect(baseEnv.PSModulePath).toBe("untrusted-modules");
    if (originalPlatform !== "win32") {
      expect(statSync(dirname(settings)).mode & 0o777).toBe(0o700);
      expect(statSync(settings).mode & 0o777).toBe(0o600);
    }
    plan.cleanup();
    plan.cleanup();
    expect(profiles[0]!.cleanup).toHaveBeenCalledTimes(1);
    expect(existsSync(settings)).toBe(false);
  });

  it("preserves the complete command text after fail-closed initialization", () => {
    const command = "Write-Output '0x10'\r\nWrite-Output \"quoted\"; # trailing content";
    const plan = preparePowerShellLaunch(command, {});
    expect(plan.args.at(-2)).toBe("-Command");
    expect(plan.args.at(-1)).toBe(POWERSHELL_MODULE_PRELUDE + command);
    expect(POWERSHELL_MODULE_PRELUDE.indexOf("$PSModuleAutoLoadingPreference = 'None'")).toBeLessThan(POWERSHELL_MODULE_PRELUDE.indexOf("Import-Module"));
    expect(POWERSHELL_MODULE_PRELUDE).toContain("$env:PSModulePath = [System.IO.Path]::Combine($PSHOME, 'Modules')");
    for (const module of ["Utility", "Management"]) {
      expect(POWERSHELL_MODULE_PRELUDE).toContain(`'Microsoft.PowerShell.${module}', 'Microsoft.PowerShell.${module}.psd1'`);
    }
    expect(POWERSHELL_MODULE_PRELUDE.match(/Microsoft\.PowerShell\.Core\\Import-Module/g)).toHaveLength(2);
    expect(POWERSHELL_MODULE_PRELUDE.match(/-Global -ErrorAction Stop/g)).toHaveLength(2);
    expect(POWERSHELL_MODULE_PRELUDE).toContain("catch { [System.Console]::Error.WriteLine('Shell module initialization failed'); exit 197 }");
  });

  it("uses a fresh configuration directory without taking ownership of a borrowed profile", () => {
    const profile = newProfile();
    const first = preparePowerShellLaunch("Get-Date", { HOME: profile.path }, profile);
    const second = preparePowerShellLaunch("Get-Date", { HOME: profile.path }, profile);
    expect(profileFactory.create).not.toHaveBeenCalled();
    expect(first.env.XDG_CONFIG_HOME).not.toBe(profile.env.XDG_CONFIG_HOME);
    expect(first.env.XDG_CONFIG_HOME).not.toBe(second.env.XDG_CONFIG_HOME);
    first.cleanup();
    second.cleanup();
    expect(profile.cleanup).not.toHaveBeenCalled();
    expect(existsSync(first.args[4]!)).toBe(true);
  });

  it("cleans up its own profile when configuration preparation fails", () => {
    const profile = newProfile();
    rmSync(profile.path, { recursive: true, force: true });
    profileFactory.create.mockReturnValue(profile);
    expect(() => preparePowerShellLaunch("Get-Date", {})).toThrow();
    expect(profile.cleanup).toHaveBeenCalledTimes(1);
  });

  it("leaves borrowed-profile cleanup with its caller on preparation failure", () => {
    const profile = newProfile();
    rmSync(profile.path, { recursive: true, force: true });
    expect(() => preparePowerShellLaunch("Get-Date", {}, profile)).toThrow();
    expect(profile.cleanup).not.toHaveBeenCalled();
  });

  it("does not claim a settings-file or user-configuration pin on an unsupported platform", () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    const plan = preparePowerShellLaunch("Get-Date", { HOME: "retained-home", PSModulePath: "untrusted", PSMODULEPATH: "other" });
    expect(plan.args.slice(0, 6)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-Command"]);
    expect(plan.args).not.toContain("-SettingsFile");
    expect(plan.env).toEqual({ HOME: "retained-home", PSModulePath: "", AVE_POWERSHELL_LOOPBACK: expect.stringContaining("RegisterPrefix") });
    expect(profileFactory.create).not.toHaveBeenCalled();
    expect(plan.args.at(-1)).toBe(POWERSHELL_MODULE_PRELUDE + POWERSHELL_EGRESS_PROXY_PRELUDE + "Get-Date");
    plan.cleanup();
  });

  it("routes a Windows command's web cmdlets through the egress proxy after module initialization unless it is a host shell", () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    const sandboxed = preparePowerShellLaunch("Invoke-WebRequest https://example.com", { HOME: "retained-home" }, newProfile());
    expect(sandboxed.args.at(-1)).toBe(POWERSHELL_MODULE_PRELUDE + POWERSHELL_EGRESS_PROXY_PRELUDE + "Invoke-WebRequest https://example.com");
    const host = preparePowerShellLaunch("Get-Date", { HOME: "retained-home" }, undefined, { hostShell: true });
    expect(host.args.at(-1)).toBe(WIN32_POWERSHELL_UTF8_CONSOLE + POWERSHELL_HOST_MODULE_PRELUDE + "Get-Date");
    sandboxed.cleanup();
    host.cleanup();
  });

  it("leaves the proxy alone off Windows", () => {
    const plan = preparePowerShellLaunch("Get-Date", { HOME: "retained-home" });
    expect(plan.args.at(-1)).toBe(POWERSHELL_MODULE_PRELUDE + "Get-Date");
    plan.cleanup();
  });

  it.runIf(originalPlatform === "win32").each([
    [{ HTTPS_PROXY: "http://127.0.0.1:9" }, "http://127.0.0.1:9/"],
    [{ HTTP_PROXY: "http://127.0.0.1:8" }, "http://127.0.0.1:8/"],
    [{}, "system"],
  ])("sets Windows PowerShell's default web proxy from %o", (proxyEnv, expected) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^https?_proxy$/i.test(key)));
    const report = "$p = [System.Net.WebRequest]::DefaultWebProxy; if ($p -is [System.Net.WebProxy]) { $p.Address.AbsoluteUri } else { 'system' }";
    const result = spawnSync(join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_EGRESS_PROXY_PRELUDE + report],
      { env: { ...env, ...proxyEnv }, encoding: "utf8", timeout: 30_000 });
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(expected);
  });

  // The web cmdlets of a real Windows PowerShell, a stand-in relay that allows only /allowed, and a server they must not reach on their own.
  it.runIf(originalPlatform === "win32").each([
    ["Invoke-WebRequest -UseBasicParsing http://127.0.0.1:PORT/a", "GET http://127.0.0.1:PORT/a"],
    ["Invoke-RestMethod http://localhost:PORT/a%2Fb?c=d%2Fe", "GET http://localhost:PORT/a%2Fb?c=d%2Fe"],
    ["irm 'http://[::1]:PORT/a'", "GET http://[0000:0000:0000:0000:0000:0000:0000:0001]:PORT/a"],
    ["irm 127.0.0.1:PORT/a -Method Post -Body x", "POST http://127.0.0.1:PORT/a"],
    ["irm https://localhost:PORT/a", "CONNECT localhost:PORT"],
    ["Set-StrictMode -Version Latest; $ErrorActionPreference = 'Stop'; irm http://127.0.0.1:PORT/a", "GET http://127.0.0.1:PORT/a"],
    ["irm http://example.invalid/a", "GET http://example.invalid/a"],
    ["irm http://localhost:PORT/allowed", "GET http://localhost:PORT/allowed", "relay carried it"],
    ["$ErrorActionPreference = 'Stop'; $env:AVE_POWERSHELL_LOOPBACK = 'class {'; irm http://example.invalid/allowed", "GET http://example.invalid/allowed", "relay carried it"],
    // Through the listener that stands before the relay in the container; it refuses loopback itself.
    ["irm http://127.0.0.1:PORT/a", undefined, "loopback destination", true],
    ["Invoke-WebRequest -UseBasicParsing https://localhost:PORT/a", undefined, "loopback destination", true],
    ["irm http://example.invalid/a", "GET http://example.invalid/a", "relay refusal text", true],
    ["irm https://example.invalid/a", "CONNECT example.invalid:443", "relay refusal text", true],
  ])("leaves the answer to the relay for %s", async (command, asked, answer = "relay refusal text", throughListener = false) => {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    const relayed: string[] = [];
    let direct = 0;
    let listener: InvocationProxyListener | undefined;
    const server = createServer((_request, response) => { direct += 1; response.end("reached"); });
    const relay = createServer((request, response) => { relayed.push(`${request.method} ${request.url}`); if (request.url?.endsWith("/allowed")) response.end("relay carried it"); else response.writeHead(403, { "Content-Length": 18 }).end("relay refusal text"); });
    relay.on("connect", (request, socket) => { socket.on("error", () => { /* the shell may reset the refused tunnel */ }); relayed.push(`CONNECT ${request.url}`); socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 18\r\n\r\nrelay refusal text"); });
    try {
      const [port, relayPort] = await Promise.all([server, relay].map(async (listener) => {
        await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
        return (listener.address() as AddressInfo).port;
      }));
      const upstream = { host: "127.0.0.1", port: relayPort ?? 0, proxyAuthorization: "Basic dXNlcjpwcm94eS1zZWNyZXQ=" };
      if (throughListener) listener = await openInvocationProxyListener({ upstream: () => upstream });
      const environment = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !/^https?_proxy$/i.test(entry[0]));
      const launch = preparePowerShellLaunch(command.replaceAll("PORT", String(port)), { ...Object.fromEntries(environment), HTTPS_PROXY: `http://user:proxy-secret@127.0.0.1:${listener?.port ?? relayPort}` });
      const shell = spawn(join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", launch.args.at(-1) ?? ""], { env: launch.env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      for (const stream of [shell.stdout, shell.stderr]) stream.on("data", (chunk) => { output += String(chunk); });
      await new Promise((resolve) => shell.on("close", resolve));
      expect(relayed).toEqual(asked === undefined ? [] : [asked.replaceAll("PORT", String(port))]);
      expect(direct).toBe(0);
      expect(output).toContain(answer);
      expect(output).not.toContain("proxy-secret");
    } finally {
      await listener?.close();
      server.close();
      relay.close();
    }
  }, 30_000);
});
