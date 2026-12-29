import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readMxcRawIpProbeScript } from "../../__tests__/support/mxc-raw-ip-probe.js";
import { win32SystemBinary } from "../../shared/windows-system-path.js";
import { windowsPowerShellEnv } from "../../shared/windows-powershell-env.js";
import { openInvocationProxyListener } from "../egress-invocation-listener.js";
import { mxcRawIpBlockingRequirement, parseMxcRawIpProbeEvidence, probeMxcPowerShellStart } from "../mxc-windows.js";

// Each case stands in for ave-job.exe --mxc-token-capabilities: exact stdout, stderr and exit code.
const CASES = `
const cases = {
  empty: ["[]\\n", "", 0],
  single: ['["S-1-15-3-1"]\\n', "", 0],
  many: ['["S-1-15-3-1","S-1-15-3-3","S-1-15-3-1024-1-2-3-4-5-6-7"]\\n', "", 0],
  "empty-stdout": ["", "", 0],
  "null-element": ["[null]\\n", "", 0],
  "number-element": ["[1]\\n", "", 0],
  "empty-element": ['[""]\\n', "", 0],
  truncated: ['["S-1-15-3-3"\\n', "", 0],
  "not-json": ["not-json\\n", "", 0],
  "bare-string": ['"S-1-15-3-1"\\n', "", 0],
  object: ["{}\\n", "", 0],
  stderr: ['["S-1-15-3-3"]\\n', "warning\\n", 0],
  "exit-125": ["", "", 125],
  "exit-126": ["", "", 126],
};
const [name, ...args] = process.argv.slice(2);
if (args.length !== 1 || args[0] !== "--mxc-token-capabilities") process.exit(99);
if (name === "stalled") {
  // A list it would print only after the deadline: read in time, it would be structural evidence.
  setTimeout(() => process.stdout.write("[]\\n"), 1000);
} else {
  const [stdout, stderr, code] = cases[name];
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
`;

describe.runIf(process.platform === "win32")("MXC start-probe capability SIDs in Windows PowerShell 5.1", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "mxc-token-capabilities-"));
    writeFileSync(join(root, "case.mjs"), CASES);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const stub = (name: string): string => {
    const file = join(root, `${name}.cmd`);
    writeFileSync(file, `@echo off\r\n"${process.execPath}" "${join(root, "case.mjs")}" ${name} %*\r\n`);
    return file;
  };

  // The actual host lookup or container probe script assembled for this start.
  async function probeScript(helper: string | undefined, target: "host" | "container" = "container"): Promise<string> {
    let script: string | undefined;
    await probeMxcPowerShellStart({
      platform: "win32", arch: "x64", resourcePath: "C:\\example\\resources", windowsBuild: null,
      probeDirectory: "C:\\example\\scratch", systemRoot: "C:\\Windows", exists: () => true, sha256: async () => "",
      ...(helper === undefined ? {} : { probeHelper: { path: helper, check: () => undefined } }),
      run: async (_file, args) => {
        if (target === "host" && args.at(-2) === "-EncodedCommand") {
          script = Buffer.from(args.at(-1) ?? "", "base64").toString("utf16le");
        } else if (target === "container" && args[0] === "--config-base64") {
          const request = JSON.parse(Buffer.from(args[1] ?? "", "base64").toString("utf8"));
          script = readMxcRawIpProbeScript(request.process.commandLine);
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    }, openInvocationProxyListener);
    if (script === undefined) throw new Error("Missing probe script");
    return script;
  }

  it("imports both host queries on their own and through the manifest on other layouts", async () => {
    const host = await probeScript(undefined, "host");
    const prelude = host.slice(0, host.indexOf("try {\n  $prefixes"));
    const verify = `
$routes = Get-Command Get-NetRoute -ListImported -ErrorAction Stop
$addresses = Get-Command Get-NetIPAddress -ListImported -ErrorAction Stop
foreach ($field in 'AddressFamily','PolicyStore','DestinationPrefix') {
  if (-not $routes.Parameters.ContainsKey($field)) { throw $field }
}
foreach ($field in 'AddressFamily','InterfaceIndex','AddressState') {
  if (-not $addresses.Parameters.ContainsKey($field)) { throw $field }
}
[Console]::WriteLine('ok')`;
    for (const imports of [prelude, prelude.replace("MSFT_NetIPAddress.cdxml", "not-installed.cdxml")]) {
      const output = execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"),
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(imports + verify, "utf16le").toString("base64")],
        { encoding: "utf8", env: windowsPowerShellEnv(), windowsHide: true });
      expect(output.trim()).toBe("ok");
    }
  });

  it("excludes a listening port and falls back to the cmdlet on an empty or failed snapshot", async () => {
    const host = await probeScript(undefined, "host");
    const lookup = host.slice(host.indexOf("try {\n  $listening"), host.indexOf("if ($port)"));
    const read = "[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()";
    expect(lookup).toContain(read);
    const harness = `
$ErrorActionPreference = 'Stop'
function Get-NetTCPConnection { param($State)
  if ($State -ne 'Listen') { throw 'unexpected state' }
  [pscustomobject]@{ LocalPort = 49152 }
}
$local = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
try {
  $local.Start()
  ${lookup}
  if ($local.LocalEndpoint.Port -notin $listening -or $port -in $listening) { throw 'listener was missed' }
} finally { $local.Stop() }
${lookup.replace(read, "@()")}
if ($port -ne 49153) { throw 'empty listener table' }
${lookup.replace(read, "$(throw 'unavailable')")}
if ($port -ne 49153) { throw 'failed listener table' }
[Console]::WriteLine('ok')`;
    const output = execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")],
      { encoding: "utf8", env: windowsPowerShellEnv(), windowsHide: true });
    expect(output.trim()).toBe("ok");
  });

  // Runs the script's own functions, capability assignment and evidence lines after a T6 no-route result.
  function evidence(script: string, budgetMs: number) {
    const functions = script.slice(script.indexOf("function Get-Remaining"), script.indexOf("\ntry {"));
    const own = (pattern: RegExp): string => {
      const line = script.split("\n").find(text => pattern.test(text));
      if (line === undefined) throw new Error(`Missing probe line ${pattern}`);
      return line;
    };
    const id = /'AVE_MXC_RAW_IP ([a-f0-9]{32}) '/.exec(script)?.[1] ?? "";
    const harness = [
      "$ErrorActionPreference = 'Stop'", "$ProgressPreference = 'SilentlyContinue'", `$probeBudget = ${budgetMs}`, "$probeClock = [Diagnostics.Stopwatch]::StartNew()",
      "$control = $true", "$t4 = 10013", "$t6 = 10051", "$tl = 10013", "$udp = 'refused-local'", functions,
      own(/^\s*\$capabilitySids = \$null\s*$/u), own(/^\s*if \(\$t6 -eq 10051 -or \$t6 -eq 10065\)/u),
      own(/^\s*\$evidence = \[ordered\]@\{/u), own(/^\s*\[Console\]::WriteLine\('AVE_MXC_RAW_IP /u),
    ].join("\n");
    const stdout = execFileSync(win32SystemBinary("WindowsPowerShell/v1.0/powershell"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")],
      { encoding: "utf8", env: windowsPowerShellEnv(), windowsHide: true });
    const frame = parseMxcRawIpProbeEvidence(stdout, id);
    if (frame === undefined) throw new Error(`Unparsed probe frame: ${stdout}`);
    return { capabilitySids: frame.capabilitySids, requirement: mxcRawIpBlockingRequirement(frame) };
  }

  it.each([
    ["empty", [], "refused-structural"],
    ["single", ["S-1-15-3-1"], "ipv6-unmeasured"],
    ["many", ["S-1-15-3-1", "S-1-15-3-3", "S-1-15-3-1024-1-2-3-4-5-6-7"], "ipv6-unmeasured"],
    ...["empty-stdout", "null-element", "number-element", "empty-element", "truncated", "not-json", "bare-string", "object",
      "stderr", "exit-125", "exit-126"].map(name => [name, null, "ipv6-unmeasured"] as const),
  ] as const)("reports %s as %j", async (name, capabilitySids, requirement) => {
    expect(evidence(await probeScript(stub(name)), 10_000)).toEqual({ capabilitySids, requirement });
  });

  it("kills a stalled helper at the probe deadline and reports no SIDs", async () => {
    expect(evidence(await probeScript(stub("stalled")), 200)).toEqual({ capabilitySids: null, requirement: "ipv6-unmeasured" });
  });

  it("reports no SIDs for a missing helper or an omitted helper path", async () => {
    for (const helper of [join(root, "missing", "ave-job.exe"), undefined]) {
      expect(evidence(await probeScript(helper), 10_000)).toEqual({ capabilitySids: null, requirement: "ipv6-unmeasured" });
    }
  });
});
