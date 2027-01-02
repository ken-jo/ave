import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requireMxcPrerequisites } from "../../__tests__/support/mxc-capability.js";
import { mxcFixtureBootstrapSha256 } from "../../__tests__/support/mxc-supervisor-install.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { buildMxcStartRequest, mxcRequestArgs, resolveHostMxcStartProbeHelper, resolveHostWxcExecPath } from "../mxc-windows.js";

const TIMEOUT = { timeout: 180_000 };
const PROXY_FORM = "http://127.0.0.1:9";

interface Answer { capabilities: string[]; proxies: string[] }

/** What a contained PowerShell holds and sees, in one of the two request forms. */
async function startedWith(proxyUrl: string | undefined): Promise<Answer> {
  const launcher = await resolveHostWxcExecPath();
  const helper = await resolveHostMxcStartProbeHelper();
  if (helper === undefined) throw new Error("The pinned Windows job helper is missing: build it first");
  const probeDirectory = join(realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-noproxy-"))), "work");
  mkdirSync(probeDirectory);
  try {
    // Started as the boot probe starts it: the call operator looks the path up first, which the container may refuse.
    const script = `
$code = $null; $held = ''; $failure = ''
try {
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = '${helper.path.replaceAll("'", "''")}'
  $start.Arguments = '--mxc-token-capabilities'
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $process = [Diagnostics.Process]::Start($start)
  $held = $process.StandardOutput.ReadToEnd()
  $process.WaitForExit()
  $code = $process.ExitCode
} catch { $failure = [string]$_ }
$proxies = @([Environment]::GetEnvironmentVariables().Keys | Where-Object { $_ -match '_proxy$' })
[ordered]@{ code = $code; held = $held; failure = $failure; proxies = $proxies } | ConvertTo-Json -Compress
`;
    const request = buildMxcStartRequest({ systemRoot: windowsSystemRoot(), probeDirectory }, script, proxyUrl, 60_000, helper.path);
    const { stdout } = await promisify(execFile)(launcher, mxcRequestArgs(request, launcher), {
      cwd: dirname(launcher), windowsHide: true, timeout: 90_000,
    });
    const answer = JSON.parse(stdout) as { code: number | null; held: string; failure: string; proxies: string[] };
    // An empty list counts only from a helper that ran.
    expect(answer, stdout).toMatchObject({ code: 0, failure: "" });
    return { capabilities: JSON.parse(answer.held) as string[], proxies: answer.proxies };
  } finally {
    await cleanupTmpDir(dirname(probeDirectory));
  }
}

const networkCapabilities = ({ capabilities }: Answer) => capabilities.filter(sid => /^S-1-15-3-[123]$/u.test(sid));

describe.runIf(process.platform === "win32")("a contained start without a proxy entry", () => {
  beforeAll(() => {
    const resourcePath = resolve("resources");
    configureHostResources({ resourcePath, isPackaged: false });
    vi.stubGlobal("__AVE_WINDOWS_JOB_SHA256__", mxcFixtureBootstrapSha256(resourcePath));
  });
  afterAll(() => vi.unstubAllGlobals());

  it("holds no network capability and sees no proxy variable", TIMEOUT, async ({ skip }) => {
    await requireMxcPrerequisites(skip);
    const control = await startedWith(PROXY_FORM);
    expect(networkCapabilities(control)).toEqual(["S-1-15-3-3"]);
    expect(control.proxies.length).toBeGreaterThan(0);

    const without = await startedWith(undefined);
    expect(networkCapabilities(without)).toEqual([]);
    expect(without.proxies).toEqual([]);
  });
});
