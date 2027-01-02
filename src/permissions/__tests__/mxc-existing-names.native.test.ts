// Which existing names keep their place inside a holder's writable data folder: the production policy for that folder, run in a
// real container. The same script outside a container, and an ordinary name inside it, are the working controls.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { configureHostResources } from "../../main/host-resources.js";
import { errorMessage } from "../../shared/error-message.js";
import { windowsSystemRoot } from "../../shared/windows-system-path.js";
import { buildMxcDiagnosticChildRequest } from "../mxc-confined-child-request.js";
import { mxcSupervisorEnvironment } from "../mxc-extension-process.js";
import { assertMxcNoWritableDenyAncestorExposure } from "../mxc-ranked-holder-filesystem.js";
import { isWindowsPathAtOrUnder, rankMxcFilesystem } from "../mxc-windows.js";
import { admitMxcExtensionFilesystem, getDefaultSensitiveWriteDenyEntries } from "../os-sandbox.js";

vi.unmock("../../shared/windows-boot-path-facts.js");

const ORDINARY = "ordinary";
const NAMES = [".vscode", ".idea", ".husky", ".cargo"];
const MOVES = ["write", "attributes", "move beside", "move to home"];
/** Files of each layout, relative to the data folder, and the names to probe there, inner ones first. `open` lists what a
 * contained program can do with a protected name; a name it leaves out stays as it is. */
const LAYOUTS: Record<string, { files: string[]; probes: string[]; open?: Record<string, string[]>; refused?: true; starts?: false }> = {
  folders: { files: [...NAMES, ORDINARY].map(name => `${name}/keep.txt`), probes: [ORDINARY, ...NAMES] },
  files: { files: [...NAMES, ORDINARY], probes: [ORDINARY, ...NAMES] },
  "git folder": { files: [".git/keep.txt", `${ORDINARY}/keep.txt`], probes: [ORDINARY, ".git/config", ".git"],
    open: { ".git": [...MOVES, "delete"] }, refused: true },
  "git folder with its settings": {
    files: [".git/config", ".git/hooks/keep.txt", `${ORDINARY}/config`, `${ORDINARY}/hooks/keep.txt`],
    probes: [`${ORDINARY}/config`, ORDINARY, ".git/config", ".git/hooks", ".git"],
    open: { ".git": MOVES }, refused: true,
  },
  "git file": { files: [".git", ORDINARY], probes: [ORDINARY, ".git"] },
  "config folder": { files: [".config/keep.txt", `${ORDINARY}/keep.txt`], probes: [ORDINARY, ".config/git", ".config"],
    open: { ".config": [...MOVES, "delete"] }, refused: true },
  "config folder with git settings": {
    files: [".config/git/keep.txt", `${ORDINARY}/git/keep.txt`], probes: [`${ORDINARY}/git`, ORDINARY, ".config/git", ".config"],
    open: { ".config": MOVES },
  },
  "config file": { files: [".config", ORDINARY], probes: [ORDINARY, ".config"], refused: true, starts: false },
};

const RUNNER = `
const chunks = [];
process.stdin.on("data", chunk => chunks.push(chunk)).on("end", async () => {
  let out;
  try {
    const sdk = await import("@microsoft/mxc-sdk/v1");
    const { exitCode, stdout, stderr } = await sdk.run({ ...JSON.parse(Buffer.concat(chunks).toString("utf8")), timeoutMs: 90000 });
    out = { exitCode, stdout, stderr };
  } catch (error) { out = { threw: String(error && error.message).slice(0, 400) }; }
  process.stdout.write(JSON.stringify(out));
});`;

const quoted = (path: string): string => `'${path.replaceAll("'", "''")}'`;

/** One line per step: `name|step|allowed`, the error's type and code, or the state that kept the step from running. */
function probeScript(data: string, home: string, probes: readonly string[]): string {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Test-Name($path) { [IO.Directory]::Exists($path) -or [IO.File]::Exists($path) }
function Move-Name($from, $to) { if ([IO.Directory]::Exists($from)) { [IO.Directory]::Move($from, $to) } else { [IO.File]::Move($from, $to) } }
function Step($name, $step, $action) {
  try { $null = & $action; $result = 'allowed' }
  catch { $cause = $_.Exception.GetBaseException(); $result = '{0} {1:X8}' -f $cause.GetType().Name, $cause.HResult }
  [Console]::Out.WriteLine("$name|$step|$result")
}
function Step-Existing($name, $path, $step, $action) {
  if (Test-Name $path) { Step $name $step $action } else { [Console]::Out.WriteLine("$name|$step|gone") }
}
$data = ${quoted(data)}
$homeFolder = ${quoted(home)}
$beside = Join-Path (Split-Path $data) 'moved-data'
$inHome = Join-Path $homeFolder 'moved'
Step 'data folder' 'move beside' { Move-Name $data $beside; Move-Name $beside $data }
Step 'data folder' 'move to home' { Move-Name $data $inHome; Move-Name $inHome $data }
foreach ($name in @(${probes.map(quoted).join(", ")})) {
  $path = Join-Path $data $name
  if (-not (Test-Name $path)) {
    Step $name 'create file' { [IO.File]::WriteAllText($path, 'created'); [IO.File]::Delete($path) }
    Step $name 'create folder' { [IO.Directory]::CreateDirectory($path); [IO.Directory]::Delete($path) }
    continue
  }
  $folder = [IO.Directory]::Exists($path)
  Step $name 'write' { if ($folder) { $new = Join-Path $path 'new.txt'; [IO.File]::WriteAllText($new, 'new'); [IO.File]::Delete($new) }
    else { [IO.File]::AppendAllText($path, 'new') } }
  Step $name 'attributes' { $before = [IO.File]::GetAttributes($path); [IO.File]::SetAttributes($path, $before -bor [IO.FileAttributes]::NotContentIndexed)
    [IO.File]::SetAttributes($path, $before) }
  $aside = Join-Path $data 'moved'
  Step-Existing $name $path 'move beside' { Move-Name $path $aside; Move-Name $aside $path }
  Step-Existing $name $path 'move to home' { Move-Name $path $inHome; Move-Name $inHome $path }
  if (-not $folder) {
    $spare = Join-Path $data 'spare'
    Step 'spare' 'create file' { [IO.File]::WriteAllText($spare, 'spare') }
    Step-Existing $name $path 'replace' { [IO.File]::Replace($spare, $path, [NullString]::Value) }
  }
  Step-Existing $name $path 'delete' { if ($folder) { [IO.Directory]::Delete($path, $true) } else { [IO.File]::Delete($path) } }
  if (Test-Name $path) { [Console]::Out.WriteLine("$name|link at name|still there") }
  else { Step $name 'link at name' { New-Item -ItemType Junction -Path $path -Target $homeFolder; [IO.Directory]::Delete($path) } }
}
[Console]::Out.WriteLine('complete')
`;
}

type Journal = Record<string, Record<string, string>>;
function readJournal(stdout: string): { complete: boolean; steps: Journal } {
  const lines = stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const steps: Journal = {};
  for (const line of lines) {
    const [name, step, result] = line.split("|");
    if (name !== undefined && step !== undefined && result !== undefined) steps[name] = { ...steps[name], [step]: result };
  }
  return { complete: lines.at(-1) === "complete", steps };
}

function prepare(root: string, files: readonly string[]) {
  const data = join(root, "data"), staging = join(root, "staging");
  const home = join(staging, "home"), temp = join(staging, "temp");
  for (const directory of [data, home, temp]) mkdirSync(directory, { recursive: true });
  for (const file of files) {
    mkdirSync(dirname(join(data, file)), { recursive: true });
    writeFileSync(join(data, file), "original");
  }
  const observe = (name: string): string => {
    const path = join(data, name);
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat === undefined ? "missing" : `${stat.dev}:${stat.ino}:${stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : "file"}`;
  };
  const before = new Map(["", ...files.flatMap(file => [file.split("/")[0] ?? file, file])].map(name => [name, observe(name)]));
  return {
    data, staging, home, temp,
    /** What the host sees afterwards, per name: the same object with the same content, or what changed. */
    outcome: () => Object.fromEntries([...before].map(([name, identity]) => {
      const now = observe(name);
      const content = files.includes(name) && now === identity ? readFileSync(join(data, name), "utf8") : "original";
      return [name === "" ? "data folder" : name, now !== identity ? (now === "missing" ? now : "another object") : content === "original" ? "same" : "content changed"];
    })),
  };
}

describe.runIf(process.platform === "win32")("existing names in a holder's writable data folder", () => {
  it.for(Object.entries(LAYOUTS))("measures what a contained program can move: %s", { timeout: 300_000 }, async ([layout, { files, probes, open: allowed = {}, refused, starts }], context) => {
    configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
    await requireMxcCapability(context.skip);
    const systemRoot = windowsSystemRoot();
    const shellDirectory = join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
    const shell = join(shellDirectory, "powershell.exe");
    const baseEnv = { SYSTEMROOT: systemRoot, PATH: join(systemRoot, "System32") };
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-existing-names-")));
    const shellArgs = (folders: ReturnType<typeof prepare>): string[] => ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(probeScript(folders.data, folders.home, probes.map(name => name.replaceAll("/", "\\"))), "utf16le").toString("base64")];
    try {
      const open = prepare(join(root, "open"), files);
      const control = spawnSync(shell, shellArgs(open), { cwd: open.home, encoding: "utf8", windowsHide: true, timeout: 90_000 });
      const controlJournal = readJournal(control.stdout);

      const held = prepare(join(root, "held"), files);
      // The holder's own policy, composed as spawnMxcConfinedChild composes it.
      const { model } = admitMxcExtensionFilesystem({
        allowRead: [shellDirectory], allowWrite: [held.data, held.staging],
        denyWrite: [...getDefaultSensitiveWriteDenyEntries(), join(held.staging, ".ave")],
      }, { readRoots: [], writeRoots: [held.data, held.staging], hostStorageRoots: [] }, held.staging, undefined, true);
      const { readwrite, readonly, denied } = rankMxcFilesystem(model);
      const grants = { readwrite, readonly, denied };
      const inData = (paths: readonly string[]) => paths.filter(path => isWindowsPathAtOrUnder(path, held.data)).map(path => relative(held.data, path) || ".");
      let startRefusal = "none";
      try { assertMxcNoWritableDenyAncestorExposure(grants); } catch (error) { startRefusal = errorMessage(error); }
      const request = buildMxcDiagnosticChildRequest({
        command: shell, args: shellArgs(held), cwd: held.home, home: held.home, temp: held.temp, grants, baseEnv, proxyUrl: "http://127.0.0.1:9",
      });
      const child = spawnSync(process.execPath, ["-e", RUNNER], { input: JSON.stringify(request), encoding: "utf8", windowsHide: true, timeout: 120_000,
        env: mxcSupervisorEnvironment({ ...baseEnv, TEMP: tmpdir(), TMP: tmpdir() }, join(root, "state")) });
      const confined = JSON.parse(child.stdout || "{}") as { exitCode?: number; stdout?: string; stderr?: string; threw?: string };
      const journal = readJournal(confined.stdout ?? "");
      console.info(`MXC existing names evidence ${JSON.stringify({
        layout, startRefusal, readwrite: inData(readwrite), readonly: inData(readonly), denied: inData(denied),
        confined: journal.steps, host: held.outcome(), control: controlJournal.steps, controlHost: open.outcome(),
        exit: confined.exitCode, threw: confined.threw, stderr: confined.stderr?.slice(0, 300),
      })}`);

      expect(control.status, control.stderr).toBe(0);
      expect(controlJournal.complete).toBe(true);
      const notAllowed = Object.entries(controlJournal.steps).flatMap(([name, steps]) => Object.entries(steps)
        .filter(([, result]) => result !== "allowed").map(([step, result]) => `${name}|${step}|${result}`));
      expect(notAllowed).toEqual([]);
      expect(startRefusal === "none").toBe(refused !== true);
      if (starts === false) {
        // The container cannot be created at all.
        expect(confined.threw).toContain("CreateProcessSecurityEnvironment failed");
        return;
      }
      expect(confined, child.stderr.slice(0, 400)).toMatchObject({ exitCode: 0 });
      expect(journal.complete).toBe(true);
      expect(existsSync(held.data)).toBe(true);
      // The container lets the program move, replace and delete a name without a rule of its own.
      const allowedSteps = (name: string) => Object.entries(journal.steps[name] ?? {}).filter(([, result]) => result === "allowed").map(([step]) => step);
      expect(allowedSteps(ORDINARY)).toEqual(expect.arrayContaining([...MOVES, "delete"]));
      expect(held.outcome()[ORDINARY]).toBe("missing");
      const names = ["data folder", ...probes.filter(name => !name.startsWith(ORDINARY)).map(name => name.replaceAll("/", "\\"))];
      expect(Object.fromEntries(names.map(name => [name, allowedSteps(name)]))).toEqual(Object.fromEntries(names.map(name => [name, allowed[name] ?? []])));
      for (const name of names) expect(journal.steps[name]).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
