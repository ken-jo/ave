import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import AdmZip from "adm-zip";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyWindowsPathKindReceipt, windowsGitArchPath } from "../../scripts/lib/windows-path-kind-build.mjs";
import { findInstallerGit } from "../../src/shared/host-git-executable.js";

const SCRIPT = path.resolve("build", "install-windows-git.ps1");
const NSH = path.resolve("build", "installer.nsh");
const source = readFileSync(SCRIPT, "utf8");
const ASSETS = [...source.matchAll(/(AMD64|ARM64) = @\{ Name = '([^']+)'; Size = (\d+); Sha256 = '([0-9a-f]{64})'; Prefix = '([a-z0-9]+)' \}/gu)]
  .map((m) => ({ arch: m[1]!, name: m[2]!, prefix: m[5]! }));
function installerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" };
  delete env.PROCESSOR_ARCHITECTURE;
  delete env.PROCESSOR_ARCHITEW6432;
  return env;
}

describe("install-windows-git.ps1 pins", () => {
  it("pins each architecture to an official Git for Windows MinGit asset by size and sha256", () => {
    const tag = /\$Tag = 'v(\d+\.\d+\.\d+)\.windows\.(\d+)'/u.exec(source);
    expect(tag).not.toBeNull();
    expect(source).toContain('$url = "https://github.com/git-for-windows/git/releases/download/$Tag/$($asset.Name)"');
    expect(ASSETS.map((asset) => [asset.arch, asset.name, asset.prefix])).toEqual([
      ["AMD64", `MinGit-${tag![1]}.${tag![2]}-64-bit.zip`, "ucrt64"],
      ["ARM64", `MinGit-${tag![1]}.${tag![2]}-arm64.zip`, "clangarm64"],
    ]);
  });

  it("is run by customInstall with the install dir the app reads git from", () => {
    const nsh = readFileSync(NSH, "utf8");
    expect(nsh).toContain('!define AVE_GIT_INSTALL_SCRIPT "install-windows-git.ps1"');
    expect(nsh).toContain('-File "$PLUGINSDIR\\${AVE_GIT_INSTALL_SCRIPT}" -InstallDir "$INSTDIR" -DownloadDir "$INSTDIR"');
    const customInstall = nsh.slice(nsh.indexOf("!macro customInstall"), nsh.indexOf("!macroend", nsh.indexOf("!macro customInstall")));
    expect(customInstall).toContain("Call aveInstallMarketplaceGit");
  });

  it("logs destination-open errors, skips Git and cleans up both extracted inputs", () => {
    const nsh = readFileSync(NSH, "utf8");
    const guardedExtracts = [...nsh.matchAll(/SetOverwrite try\s+ClearErrors\s+File \/oname=\$PLUGINSDIR\\(\S+) "[^"]+"\s+SetOverwrite lastused\s+IfErrors ave_git_extract_failed/gu)];
    expect(guardedExtracts.map((match) => match[1])).toEqual([expect.stringMatching(/^\$\{AVE_GIT_INSTALL_SCRIPT\}$/u), "ave-git-arch.exe"]);
    expect(nsh).toMatch(/ave_git_extract_failed:\s+StrCpy \$R7 "1"\s+StrCpy \$R8 "[^"]+"\s+ave_git_query_failed:\s+DetailPrint "[^"]+"[\s\S]+?ave_git_done:\s+Delete "\$PLUGINSDIR\\ave-git-arch\.exe"\s+Delete "\$PLUGINSDIR\\\$\{AVE_GIT_INSTALL_SCRIPT\}"/u);
  });

  it("keeps the exit code and the script's message where a silent setup can be read afterwards", () => {
    const nsh = readFileSync(NSH, "utf8");
    // ExecToStack pushes the output first, so the exit code is popped before it.
    expect(nsh).toMatch(/nsExec::ExecToStack '[^\n]+\$\{AVE_GIT_INSTALL_SCRIPT\}[^\n]+'\s+Pop \$R7\s+Pop \$R8\s/u);
    expect(nsh).toMatch(/ave_git_query_failed:[\s\S]+?FileOpen \$R9 "\$INSTDIR\\git-install-failure\.txt" w\s+IfErrors ave_git_done\s+FileWrite \$R9 "exit \$R7\$\\r\$\\n\$R8"\s+FileClose \$R9\s+ave_git_done:/u);
  });

  it("uses explicit redirects for authenticated downloads and retains the anonymous request", () => {
    expect(source).toContain("$request.AllowAutoRedirect = $false");
    expect(source).toContain("if ($Uri.Scheme -ne 'https')");
    expect(source).toContain("$Uri.DnsSafeHost -in @('github.com', 'api.github.com')");
    expect(source).toContain('$request.Headers[\'Authorization\'] = "Bearer $Token"');
    expect(source).toContain("if ($env:GITHUB_TOKEN) { $env:GITHUB_TOKEN } else { $env:GH_TOKEN }");
    expect(source).toContain("Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -TimeoutSec 600");
  });
});

/** How long one started script may take. A test's own limit has to be longer, or this one never applies. */
const SCRIPT_LIMIT_MS = 60_000;

describe.runIf(process.platform === "win32")("install-windows-git.ps1 on Windows", { timeout: SCRIPT_LIMIT_MS + 5_000 }, () => {
  let dir: string;
  let native: (typeof ASSETS)[number];
  let helperDigest: string;
  beforeAll(() => {
    const arch = process.arch === "arm64" ? "ARM64" : "AMD64";
    const asset = ASSETS.find((candidate) => candidate.arch === arch);
    if (!asset) throw new Error("Missing native MinGit pin");
    native = asset;
    helperDigest = verifyWindowsPathKindReceipt(process.cwd(), process.arch, { gitArch: true }).gitArchSha256;
  });
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ave-install-git-"));
  });
  afterEach(() => removeFixture(dir));

  function removeFixture(fixturePath: string): void {
    const entry = lstatSync(fixturePath, { throwIfNoEntry: false });
    if (!entry) return;
    // Inspect junctions and symlinks without following their targets.
    if (!entry.isDirectory()) {
      unlinkSync(fixturePath);
      return;
    }
    for (const name of readdirSync(fixturePath)) {
      removeFixture(path.join(fixturePath, name));
    }
    rmdirSync(fixturePath);
  }

  /** A MinGit-shaped zip, and a copy of the script that fetches it from disk with pins of `pinBytes` (the zip itself by default). */
  function stage(options: { pinBytes?: Buffer; files?: string[]; reply?: string; prefix?: string; missingHelper?: boolean; badHelperHash?: boolean; require32BitShell?: boolean; archive?: "damaged" | "missing" } = {}) {
    const prefix = options.prefix ?? native.prefix;
    const archive = new AdmZip();
    for (const file of options.files ?? ["cmd/git.exe", `${prefix}/bin/git-remote-https.exe`, `${prefix}/libexec/git-core/git-upload-pack.exe`, "usr/bin/ssh.exe"]) {
      archive.addFile(file, Buffer.from("stub"));
    }
    const zip = path.join(dir, "asset.zip");
    archive.writeZip(zip);
    if (options.archive === "damaged") writeFileSync(zip, "not a zip");
    const pinned = options.pinBytes ?? readFileSync(zip);
    let script = source
      .replace(/\$url = "[^"]+"/u, `$url = '${pathToFileURL(zip).href}'`)
      .replace(/Size = \d+; Sha256 = '[0-9a-f]{64}'/gu, `Size = ${pinned.length}; Sha256 = '${createHash("sha256").update(pinned).digest("hex")}'`);
    if (script.includes('$url = "https:')) throw new Error("Fixture did not replace the network URL");
    if (options.require32BitShell) {
      script = script.replace("$ErrorActionPreference = 'Stop'", "$ErrorActionPreference = 'Stop'\nif ([IntPtr]::Size -ne 4) { throw 'Expected a 32-bit shell' }");
    }
    if (options.reply) {
      const fixture = script.replace("  $reply = @(& $helper)\n  $queryExit = $LASTEXITCODE", options.reply);
      if (fixture === script) throw new Error("Fixture did not replace the helper invocation");
      script = fixture;
    }
    if (options.archive === "missing") rmSync(zip);
    if (!options.missingHelper) copyFileSync(windowsGitArchPath(process.arch), path.join(dir, "ave-git-arch.exe"));
    const gitArchSha256 = options.badHelperHash ? "0".repeat(64) : helperDigest;
    const scriptPath = path.join(dir, "install-windows-git.ps1");
    writeFileSync(scriptPath, script);
    const install = path.join(dir, "install");
    mkdirSync(install);
    return { scriptPath, install, gitArchSha256 };
  }

  // customInstall downloads into $INSTDIR itself, which only an administrator can write.
  function run({ scriptPath, install, gitArchSha256 }: ReturnType<typeof stage>, shell = "powershell.exe") {
    return spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath,
      "-InstallDir", install, "-DownloadDir", install, "-GitArchSha256", gitArchSha256], {
      env: installerEnv(), encoding: "utf8", timeout: SCRIPT_LIMIT_MS,
    });
  }

  it("recomputes authorization at each redirect and strips it from asset hosts", () => {
    const start = source.indexOf("function Save-AuthenticatedRelease(");
    const end = source.indexOf("\n\ntry {", start);
    const download = source.slice(start, end)
      .replace("[Net.WebRequest]::Create($Uri)", "(New-FixtureRequest $Uri)");
    const output = path.join(dir, "download");
    const fixture = `${download}
$ErrorActionPreference = 'Stop'
$script:requests = @()
$script:locations = @('https://api.github.com/asset', 'https://objects.githubusercontent.com/asset', 'https://github.com.evil.invalid/asset')
function New-FixtureRequest([Uri]$Uri) {
  $request = [pscustomobject]@{ Uri = $Uri; Headers = @{}; AllowAutoRedirect = $true; Timeout = 0; ReadWriteTimeout = 0 }
  $request | Add-Member ScriptMethod GetResponse {
    $script:requests += @{ uri = $this.Uri.AbsoluteUri; authorization = $this.Headers['Authorization']; automatic = $this.AllowAutoRedirect }
    $index = $script:requests.Count - 1
    $location = if ($index -lt $script:locations.Count) { $script:locations[$index] } else { $null }
    $response = [pscustomobject]@{ StatusCode = $(if ($location) { 302 } else { 200 }); Headers = @{ Location = $location } }
    $response | Add-Member ScriptMethod GetResponseStream { [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes('verified bytes')) }
    $response | Add-Member ScriptMethod Dispose {}
    return $response
  }
  return $request
}
Save-AuthenticatedRelease -Uri 'https://github.com/asset' -Path $env:FIXTURE_OUTPUT -Token 'fixture-token'
ConvertTo-Json -Compress -InputObject @($script:requests)
`;
    const scriptPath = path.join(dir, "redirect-fixture.ps1");
    writeFileSync(scriptPath, fixture);
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", scriptPath], {
      env: { ...installerEnv(), FIXTURE_OUTPUT: output }, encoding: "utf8", timeout: SCRIPT_LIMIT_MS,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { uri: "https://github.com/asset", authorization: "Bearer fixture-token", automatic: false },
      { uri: "https://api.github.com/asset", authorization: "Bearer fixture-token", automatic: false },
      { uri: "https://objects.githubusercontent.com/asset", authorization: null, automatic: false },
      { uri: "https://github.com.evil.invalid/asset", authorization: null, automatic: false },
    ]);
    expect(readFileSync(output, "utf8")).toBe("verified bytes");
  });

  it("places a verified archive at <install>\\git and deletes the download", () => {
    const staged = stage();
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const root = path.join(staged.install, "git");
    expect(statSync(path.join(root, "cmd", "git.exe")).isFile()).toBe(true);
    expect(readdirSync(staged.install)).toEqual(["git"]);
    // The layout the app reads must match what the script placed.
    expect(findInstallerGit(root)).toEqual({ path: path.join(root, "cmd", "git.exe"), root, prefix: native.prefix });
  });

  it("blocks renaming the helper before hashing and immediately before launch", () => {
    const staged = stage();
    const checkRename = `
  try {
    [IO.File]::Move($helper, "$helper.moved")
    throw 'Helper could be renamed while it should be held'
  } catch {
    if ($_.Exception.InnerException -isnot [IO.IOException]) { throw }
  }
`;
    const fixture = readFileSync(staged.scriptPath, "utf8")
      .replace("  if ($GitArchSha256 -cnotmatch", `${checkRename}  if ($GitArchSha256 -cnotmatch`)
      .replace("  $reply = @(& $helper)", `${checkRename}  $reply = @(& $helper)`);
    expect(fixture.split(checkRename)).toHaveLength(3);
    expect(fixture).toContain("[IO.FileShare]::Read, $null,");
    writeFileSync(staged.scriptPath, fixture);
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const helper = path.join(dir, "ave-git-arch.exe");
    renameSync(helper, `${helper}.moved`);
  });

  it.each([
    { arch: "AMD64", prefix: "ucrt64" },
    { arch: "ARM64", prefix: "clangarm64" },
  ])("maps query reply $arch to its pinned layout", ({ arch, prefix }) => {
    const staged = stage({ reply: `  $reply = @('${arch}')\n  $queryExit = 0`, prefix });
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(findInstallerGit(path.join(staged.install, "git"))?.prefix).toBe(prefix);
    expect(readdirSync(staged.install)).toEqual(["git"]);
  });

  it("selects the native layout from a 32-bit shell without architecture variables", () => {
    const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "SysWOW64", "WindowsPowerShell", "v1.0", "powershell.exe");
    const staged = stage({ require32BitShell: true });
    const result = run(staged, shell);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(findInstallerGit(path.join(staged.install, "git"))?.prefix).toBe(native.prefix);
  });

  it.each(["helper symlink", "parent junction"] as const)("rejects a %s before hashing", (kind) => {
    const staged = stage();
    const link = kind === "parent junction" ? path.join(dir, "junction") : path.join(dir, "ave-git-arch.exe");
    const target = kind === "parent junction" ? dir : path.join(dir, "ordinary.exe");
    if (kind === "helper symlink") {
      copyFileSync(link, target);
      rmSync(link);
    }
    let linkCreated = false;
    try {
      try {
        symlinkSync(target, link, kind === "parent junction" ? "junction" : "file");
        linkCreated = true;
      } catch (error) {
        if (!["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        if (kind === "helper symlink") copyFileSync(target, link);
        const mockPath = kind === "parent junction" ? "$PSScriptRoot" : "$helper";
        const script = readFileSync(staged.scriptPath, "utf8").replace(
          "[IO.File]::GetAttributes($path) -band",
          `$(if ($path -eq ${mockPath}) { [IO.FileAttributes]::ReparsePoint } else { [IO.File]::GetAttributes($path) }) -band`,
        );
        writeFileSync(staged.scriptPath, script);
      }
      if (linkCreated && kind === "parent junction") staged.scriptPath = path.join(link, path.basename(staged.scriptPath));
      const result = run(staged);
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("helper path contains a reparse point");
      expect(readdirSync(staged.install)).toEqual([]);
    } finally {
      if (linkCreated) unlinkSync(link);
    }
  });

  it("keeps exit 5 for an unsupported native machine", () => {
    const staged = stage({ reply: "  $reply = @('0x014C')\n  $queryExit = 5" });
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(5);
    expect(result.stdout).toContain("no pinned MinGit for 0x014C");
    expect(readdirSync(staged.install)).toEqual([]);
  });

  it.each([
    { label: "missing helper", missingHelper: true },
    { label: "helper hash mismatch", badHelperHash: true },
    { label: "missing reply", reply: "  $reply = @()\n  $queryExit = 0" },
    { label: "malformed reply", reply: "  $reply = @('amd64')\n  $queryExit = 0" },
    { label: "duplicate reply", reply: "  $reply = @('AMD64', 'AMD64')\n  $queryExit = 0" },
    { label: "contradictory reply", reply: "  $reply = @('0x8664')\n  $queryExit = 5" },
    { label: "API failure", reply: "  $reply = @()\n  $queryExit = 1" },
  ])("preserves both Git directories on $label", (options) => {
    const staged = stage(options);
    for (const name of ["git", "git.partial"]) {
      const directory = path.join(staged.install, name);
      mkdirSync(directory);
      writeFileSync(path.join(directory, "marker"), name);
    }
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(readdirSync(staged.install)).toEqual(["git", "git.partial"]);
    for (const name of ["git", "git.partial"]) {
      expect(readFileSync(path.join(staged.install, name, "marker"), "utf8")).toBe(name);
    }
  });

  it.each([{ archive: "damaged", exit: 4 }, { archive: "missing", exit: 2 }] as const)(
    "cleans up a $archive archive", ({ archive, exit }) => {
      const staged = stage({ archive });
      const result = run(staged);
      expect(result.status, result.stdout + result.stderr).toBe(exit);
      expect(readdirSync(staged.install)).toEqual([]);
    },
  );

  it("rejects an archive with the pinned size and different bytes", () => {
    const staged = stage();
    const zip = path.join(dir, "asset.zip");
    const bytes = readFileSync(zip);
    bytes.writeUInt8(bytes.readUInt8(0) ^ 1, 0);
    writeFileSync(zip, bytes);
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(3);
    expect(readdirSync(staged.install)).toEqual([]);
  });

  it("refuses an archive whose bytes differ from the pin and places nothing", () => {
    const staged = stage({ pinBytes: Buffer.from("not the archive") });
    mkdirSync(path.join(staged.install, "git", "cmd"), { recursive: true });
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(3);
    expect(readdirSync(staged.install)).toEqual([]);
  });

  it("refuses a verified archive laid out under mingw64 and leaves no partial tree", () => {
    const staged = stage({ files: ["cmd/git.exe", "mingw64/bin/git-remote-https.exe", "mingw64/libexec/git-core/git-upload-pack.exe"] });
    const result = run(staged);
    expect(result.status, result.stdout + result.stderr).toBe(4);
    expect(existsSync(path.join(staged.install, "git"))).toBe(false);
    expect(readdirSync(staged.install)).toEqual([]);
  });
});
