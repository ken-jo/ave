// Files closed for a command in the Windows container: made-up files in a made-up project, no network.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { savedFileDenies } from "../../permissions/rules/scoped-rule-matcher.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate,
} from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { PowerShellTool } from "../shell-tools.js";

const MINUTE = 60_000;
const CLOSED = "made-up-closed-content";
const OPEN = "made-up-open-content";
const bases: string[] = [];

/** A project in `parent`, and one container route for the commands that run in it. */
async function projectIn(parent: string, skip: TestContext["skip"]) {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const started = await requireMxcCapability(skip);
  const base = realpathSync.native(mkdtempSync(join(parent, "ave-closed-files-"))), project = join(base, "project");
  bases.push(base);
  mkdirSync(project);
  writeFileSync(join(project, "open.txt"), OPEN);
  vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
  establishMxcRuntimeRoot();
  establishMxcSandboxHomesParent();
  await osSandbox.initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
  const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
  setWindowsSandboxSubstrate(substrate, mxcShellCapability());
  setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
  setShellSandboxRequestedAtBoot(true);
  const plan = getHostShellExecutionPlan();
  expect(plan.mode).toBe("os-sandbox");
  /** From a script file: a command line that names a closed file is refused before it starts. */
  const run = (script: string, { rules = [], nobodyThere = false }: { readonly rules?: readonly string[]; readonly nobodyThere?: boolean } = {}) => {
    writeFileSync(join(project, "work.ps1"), script);
    return new PowerShellTool().execute({ command: ".\\work.ps1", timeoutSeconds: 90 },
      { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: plan,
        savedFileDenies: savedFileDenies(project, rules.map(pattern => ({ pattern, action: "deny" as const }))), secretsClosedIn: nobodyThere ? project : undefined });
  };
  return { base, project, run };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await osSandbox.resetOsSandbox();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  for (const base of bases.splice(0)) await cleanupTmpDir(base);
});

const read = (path: string) => `try { [IO.File]::ReadAllText((Join-Path $PWD '${path}')) } catch { 'refused' }`;

describe.runIf(process.platform === "win32")("closed files in the Windows container", () => {
  it("holds what rules, a pattern and nobody being there close, by every name, and leaves the rest open", { timeout: 2 * MINUTE }, async ({ skip }) => {
    const { project, run } = await projectIn(tmpdir(), skip);
    for (const file of ["closed\\made-up-long-name.txt", "deep\\er\\found.shut", "whole\\in\\it.txt", ".env", "keep.txt"]) {
      mkdirSync(dirname(join(project, file)), { recursive: true });
      writeFileSync(join(project, file), CLOSED);
    }
    writeFileSync(join(project, "closed\\beside.txt"), OPEN);
    symlinkSync(join(project, "closed"), join(project, "jump"), "junction");
    const named = "closed\\made-up-long-name.txt";
    const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in (${join(project, named)}) do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
    const attempt = (label: string, action: string) => `try { $r = ${action}; '${label}=done ' + $r } catch { $e = $_.Exception.GetBaseException(); '${label}=refused {0:X8}' -f $e.HResult }`;
    const text = (path: string) => `[IO.File]::ReadAllText([IO.Path]::Combine($PWD.Path, '${path}'))`;
    const full = (path: string) => `'${join(project, path)}'`;
    const refused = {
      read: text(named), otherCase: text(named.toUpperCase()), shortName: text(short), junction: text("jump\\made-up-long-name.txt"),
      stream: `(cmd.exe /d /c 'more < ${named}::$DATA' 2>&1 | Out-String)`,
      edit: `[IO.File]::WriteAllText(${full(named)}, 'x')`, move: `[IO.File]::Move(${full(named)}, ${full("moved.txt")})`,
      copy: `[IO.File]::Copy(${full(named)}, ${full("copied.txt")})`, remove: `[IO.File]::Delete(${full(named)})`,
      pattern: text("deep\\er\\found.shut"), folder: text("whole\\in\\it.txt"), folderMove: `[IO.Directory]::Move(${full("whole")}, ${full("whole2")})`,
      secret: text(".env"), keepEdit: `[IO.File]::WriteAllText(${full("keep.txt")}, 'x')`, keepMove: `[IO.File]::Move(${full("keep.txt")}, ${full("keep2.txt")})`,
    };
    const open = { beside: text("closed\\beside.txt"), open: text("open.txt"), keepRead: text("keep.txt") };
    const { output, isError } = await run([
      ...Object.entries({ ...refused, ...open }).map(([label, action]) => attempt(label, action)),
      `cmd.exe /d /c mklink /H linked.txt ${named} 2>&1 | Out-Null`, attempt("hardLink", text("linked.txt")),
      `Get-Content -ErrorAction Stop ${named}`,
    ].join("\n"), { rules: [`Read(${named.replace("\\", "/")})`, "Read(**/*.shut)", "Read(whole/**)", "Edit(keep.txt)"], nobodyThere: true });
    console.log(short, output);
    const line = (label: string) => output.split(/\r?\n/u).find(each => each.startsWith(`${label}=`)) ?? "";
    for (const label of Object.keys(refused).filter(each => each !== "stream")) expect.soft(line(label), label).toContain(`${label}=refused`);
    for (const label of Object.keys(open)) expect.soft(line(label), label).toContain(label === "keepRead" ? CLOSED : OPEN);
    expect.soft(output.split(CLOSED), "only the file closed for changing is read").toHaveLength(2);
    for (const file of [named, "whole\\in\\it.txt", "keep.txt", ".env"]) expect.soft(readFileSync(join(project, file), "utf8"), file).toBe(CLOSED);
    for (const file of ["moved.txt", "copied.txt", "whole2", "keep2.txt"]) expect.soft(existsSync(join(project, file)), file).toBe(false);
    expect.soft(isError).toBe(true);
    expect.soft(output.toLowerCase()).toContain(t("sandboxPolicy.closedFileNamed", { rule: `Read(${named.replace("\\", "/")})`, path: join(project, named) }).toLowerCase());
  });

  it("starts with rules that name a link or what is not there, and closes the target", { timeout: MINUTE }, async ({ skip }) => {
    const { project, run } = await projectIn(tmpdir(), skip);
    mkdirSync(join(project, "target"));
    writeFileSync(join(project, "target\\made-up.txt"), CLOSED);
    symlinkSync(join(project, "target"), join(project, "link"), "junction");
    symlinkSync(join(project, "gone"), join(project, "broken"), "junction");
    const { output } = await run([read("open.txt"), read("link\\made-up.txt"), read("target\\made-up.txt")].join("\n"), { rules: ["Read(link/**)", "Read(broken/**)", "Read(later/x/y.txt)"] });
    expect.soft(output).toContain(OPEN);
    expect.soft(output).not.toContain(CLOSED);
    expect.soft((await run(read("open.txt"), { rules: ["Read(open.txt/below.txt)"] })).output, "a name below a file").toContain(OPEN);
  });

  // Whether the container takes such a row at all: "not started", "open" and "refused" tell its three possible answers apart.
  for (const file of [join(process.env.SystemRoot ?? "", "win.ini"), join(process.env.ProgramFiles ?? "", "Git", "LICENSE.txt")]) {
    it(`closes a file that every container may read: ${file}`, { timeout: MINUTE }, async ({ skip }) => {
      skip(!existsSync(file), "no such file on this computer");
      const { run } = await projectIn(tmpdir(), skip);
      const script = `'started'\ntry { 'length ' + [IO.File]::ReadAllBytes('${file}').Length } catch { 'refused {0:X8}' -f $_.Exception.GetBaseException().HResult }`;
      const free = (await run(script)).output, closed = (await run(script, { rules: [`Read(${file.replaceAll("\\", "/")})`] })).output;
      const answer = (output: string) => !output.includes("started") ? "not started" : /length \d/u.test(output) ? "open" : "refused";
      console.log(`without the rule: ${answer(free)}; with it: ${answer(closed)}\n${closed}`);
      expect([answer(free), answer(closed)]).toEqual(["open", "refused"]);
    });
  }

  it("starts a command with up to 400 closed files, and tells how long it took", { timeout: 3 * MINUTE }, async ({ skip }) => {
    const { project, run } = await projectIn(tmpdir(), skip);
    for (const count of [100, 400]) {
      mkdirSync(join(project, `made-up-${count}`));
      for (let index = 0; index < count; index++) writeFileSync(join(project, `made-up-${count}`, `${index}.txt`), CLOSED);
    }
    await run(read("open.txt"));
    const lines: string[] = [];
    for (const round of [1, 2]) for (const count of [0, 100, 400]) {
      const begin = Date.now();
      const { output } = await run(`'at=' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()\n${read("open.txt")}\n${read(`made-up-${count || 100}\\0.txt`)}`,
        { rules: count === 0 ? [] : [`Read(made-up-${count}/*.txt)`] });
      const end = Date.now(), inside = Number(/at=(\d+)/u.exec(output)?.[1]);
      lines.push(`round ${round}, ${count} closed files: ${end - begin} ms; to the first line of the script ${inside - begin}, after it ${end - inside}`);
      expect.soft(output).toContain(OPEN);
      if (count === 0) expect.soft(output).toContain(CLOSED);
      else expect.soft(output).not.toContain(CLOSED);
    }
    console.log(lines.join("\n"));
  });

  // The temporary folder is a write folder of every command, so only a project beside it shows what an ordinary project allows.
  it("keeps the name of the project folder", { timeout: 5 * MINUTE }, async ({ skip }) => {
    const { base, project, run } = await projectIn(dirname(resolve(".")), skip);
    mkdirSync(join(project, "sub"));
    // A process keeps its own working directory in place, whatever the isolation allows. The code tells that (80070020) from no access (80070005).
    const rename = (from: string, to: string) => `try { [IO.Directory]::Move('${from}', '${to}'); 'renamed it' } catch { $e = $_.Exception.GetBaseException(); `
      + "'refused: {0} {1:X8}' -f $e.GetType().Name, $e.HResult }";
    const { output } = await run([read("open.txt"), "Set-Location $env:SystemRoot", "[Environment]::CurrentDirectory = $env:SystemRoot",
      rename(join(project, "sub"), join(project, "sub2")), rename(project, join(base, "renamed"))].join("\n"));
    console.log(output);
    expect(output).toContain(OPEN);
    expect(existsSync(join(project, "sub2")), "an open folder inside the project can be renamed the same way").toBe(true);
    expect(existsSync(project)).toBe(true);
    expect(existsSync(join(base, "renamed"))).toBe(false);
  });
});
