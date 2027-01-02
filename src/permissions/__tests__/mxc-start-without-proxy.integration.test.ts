import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { requireMxcPrerequisites } from "../../__tests__/support/mxc-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { buildMxcStartRequest, mxcRequestArgs, resolveHostMxcStartProbeHelper, resolveHostWxcExecPath } from "../mxc-windows.js";

const TIMEOUT = { timeout: 180_000 };
const PROXY_FORM = "http://127.0.0.1:9";

interface Answer { capabilities: string[]; proxies: string[]; name: string }

/** What a contained PowerShell holds and sees, in one of the two request forms. */
async function startedWith(proxyUrl: string | undefined): Promise<Answer> {
  const launcher = await resolveHostWxcExecPath();
  const helper = await resolveHostMxcStartProbeHelper();
  if (helper === undefined) throw new Error("The pinned Windows job helper is missing: build it first");
  const probeDirectory = join(realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-noproxy-"))), "work");
  mkdirSync(probeDirectory);
  try {
    const script = `
$held = (& '${helper.path}' --mxc-token-capabilities) -join ''
$name = 'resolved'
try { [void][Net.Dns]::GetHostAddresses([Environment]::MachineName) } catch { $name = 'failed' }
$proxies = @([Environment]::GetEnvironmentVariables().Keys | Where-Object { $_ -match '_proxy$' })
[ordered]@{ capabilities = @($held | ConvertFrom-Json | ForEach-Object { $_ }); proxies = $proxies; name = $name } | ConvertTo-Json -Compress
`;
    const request = buildMxcStartRequest({ systemRoot: windowsSystemRoot(), probeDirectory }, script, proxyUrl, 60_000, helper.path);
    const { stdout } = await promisify(execFile)(launcher, mxcRequestArgs(request, launcher), {
      cwd: dirname(launcher), windowsHide: true, timeout: 90_000,
    });
    return JSON.parse(stdout) as Answer;
  } finally {
    await cleanupTmpDir(dirname(probeDirectory));
  }
}

const networkCapabilities = ({ capabilities }: Answer) => capabilities.filter(sid => /^S-1-15-3-[123]$/u.test(sid));

describe.runIf(process.platform === "win32")("a contained start without a proxy entry", () => {
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

  it("holds no network capability and sees no proxy variable", TIMEOUT, async ({ skip }) => {
    await requireMxcPrerequisites(skip);
    const control = await startedWith(PROXY_FORM);
    expect(networkCapabilities(control)).toEqual(["S-1-15-3-3"]);
    expect(control.proxies.length).toBeGreaterThan(0);

    const without = await startedWith(undefined);
    expect(networkCapabilities(without)).toEqual([]);
    expect(without.proxies).toEqual([]);

    await expect(lookup(hostname())).resolves.toBeDefined();
    console.info(`own computer name inside: with proxy ${control.name}, without ${without.name}`);
  });
});
