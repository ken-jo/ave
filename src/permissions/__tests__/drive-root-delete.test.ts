import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { configureHostResources } from "../../main/host-resources.js";
import { PermissionManager, type PermissionCheckContext } from "../permission-manager.js";
import { PermissionTestResources } from "./test-resources.js";

// These rows read a decision only. Nothing here may start a program.
vi.mock("node:child_process", async (original) => {
  const refuse = (): never => { throw new Error("A decision row started a program"); };
  return { ...await original<typeof import("node:child_process")>(), spawn: refuse, exec: refuse, execFile: refuse };
});

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

const windows = process.platform === "win32";
const resources = new PermissionTestResources();
afterEach(async () => { await resources.cleanup(); });

type Dialect = "bash" | "powershell";
const MODES = ["allow", "auto", "strict"] as const;

function decide(dialect: Dialect, command: string, mode: typeof MODES[number] = "allow", context: Partial<PermissionCheckContext> = {}, cwd?: string) {
  const root = realpathSync.native(resources.makeTmpDir("ave-drive-root-"));
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.setMode(mode);
  manager.setRules([{ pattern: dialect, action: "allow" }]);
  return manager.checkDetailed(dialect, "builtin", "shell", null, {
    ruleSubject: { kind: "shell", dialect, command, cwd: cwd ?? root }, ...context,
  });
}

const REFUSED: [Dialect, string][] = [
  ["bash", "rm -rf /"], ["bash", "rm -r /"], ["bash", "rm -rf /*"], ["bash", "cd / && rm -rf *"], ["bash", "cd / && rm -rf ."],
  ["bash", "find / -delete"], ["bash", "bash -c 'rm -r /'"], ["bash", "git -C / clean -fdx"],
  ["bash", "rm -rf /Volumes/USB"], ["bash", "rm -rf /Volumes/USB/*"], ["bash", "rm -rf /mnt/d"], ["bash", "rm -r /media/me/USB/"],
  ["bash", "find / -exec rm -rf {} \\;"], ["bash", "find / -mindepth 1 -exec rm -r {} +"], ["bash", "find / | xargs rm -rf"], ["bash", "find / -print0 | xargs -0 rm -r"],
  ["powershell", "Get-ChildItem / | Remove-Item -Recurse"], ["powershell", "Remove-Item / -Recurse"], ["powershell", "Remove-Item -Recurse -Force /Volumes/USB/*"],
  ...(windows ? [
    ["bash", "npx -c 'rd /s /q D:\\'"], ["powershell", "npx -c 'rd /s /q D:\\'"], ["bash", "npm exec --call='rd /s/q D:\\'"], ["powershell", "npx --registry https://registry.npmjs.org -c 'rd /s /q D:\\'"],
    ...["cmd /c", "npx -c"].flatMap((runner) => ["call rd /s /q D:\\", "@rd /s /q D:\\", "(rd /s /q D:\\)", "(cd /d D:\\ && rd /s /q .)", "echo x & call rd /s /q D:\\", "echo x && (call del /s /q D:\\*)", "cmd /c rd /s /q D:\\", "call cmd /c rd /s /q D:\\", "call cmd /c call cmd /c rd /s /q D:\\"]
      .flatMap((text) => [["bash", `${runner.replace("/c", "//c")} '${text}'`], ["powershell", `${runner} '${text}'`]])),
    ["bash", "rm -rf C:/"], ["bash", "rm -r 'D:\\'"], ["bash", "rm -rf D:/*"], ["bash", "rm -rf /c/"], ["bash", "rm -rf /d/*"], ["bash", "rm -rf //server/share/"],
    ["bash", "cd D:/ && rm -rf ./*"], ["bash", "find D:/ -delete"], ["bash", "cmd //c 'rd /s /q D:\\'"], ["bash", "cmd //c 'del /s /q D:\\*'"], ["bash", "cmd //c 'format D:'"],
    ["bash", "cmd //c 'rd /s/q D:\\'"], ["bash", "cmd //c 'rd/s/q D:\\'"], ["bash", "cmd //c 'del/s/q D:\\*'"], ["bash", "cmd //c 'cd /d D:\\ && rd /s /q .'"], ["bash", "cmd //c 'cd /d D:\\ && del /s/q *'"],
    ["bash", "cmd //c 'D: & rd /s /q .'"], ["powershell", "cmd /c 'D: && del /s /q *'"], ["powershell", "cmd /c 'D: & rd /s /q .'"],
    ["powershell", "cmd /c 'rd/s/q D:\\'"], ["powershell", "cmd /c 'cd /d D:\\ && rd /s /q .'"],
    ["powershell", "Format-Volume -DriveLetter D"], ["powershell", "Clear-Disk -Number 1"], ["powershell", "'D:\\' | Remove-Item -Recurse"], ["powershell", "Get-Item D:\\ | Remove-Item -Recurse"],
    ["powershell", "Get-ChildItem D:\\ -ErrorAction SilentlyContinue | Remove-Item -Recurse"], ["powershell", "Get-ChildItem -Path D:\\ -Force -ea 0 | Remove-Item -Recurse"],
    ["bash", "find D:/ | xargs rm -rf"], ["bash", "find D:/ -exec rm -rf {} +"],
    ["powershell", "Get-ChildItem D:\\ -Force -Recurse | Remove-Item -Recurse -Force"], ["powershell", "gci D:\\ | ri -r"], ["powershell", "ls D:\\* | rm -Recurse"], ["powershell", "cd D:\\; dir | ri -Recurse"],
    ["powershell", "Remove-Item C:\\ -Recurse -Force"], ["powershell", "ri -r D:\\*"], ["powershell", "rm -Recurse 'D:/'"], ["powershell", "rd D: -Recurse"],
    ["powershell", "del -LiteralPath \\\\?\\D:\\ -Recurse"], ["powershell", "Remove-Item \\\\server\\share -Recurse"], ["powershell", "cd D:\\; Remove-Item * -Recurse"],
    ["powershell", "pwsh -Command \"Remove-Item D:\\ -Recurse\""], ["powershell", "cmd /c rd /s /q D:\\"], ["powershell", "cmd /c \"del /s D:\\*\""],
  ] as [Dialect, string][] : []),
];

const ORDINARY: [Dialect, string][] = [
  ["bash", "rm -rf /tmp/x"], ["bash", "rm -rf ./*"], ["bash", "rm -rf build"], ["bash", "rm -rf /Users/me/project/build"], ["bash", "rm -rf /Volumes/USB/work"],
  ["bash", "find . -name '*.tmp' -delete"], ["bash", "find / -name x.tmp -delete"], ["bash", "git clean -fd"], ["bash", "ls /"], ["bash", "rm -rf \"$FOLDER\""], ["bash", "echo 'rm -rf /'"],
  ["bash", "find / -name x -exec rm -rf {} \\;"], ["bash", "find build -exec rm -rf {} +"], ["bash", "find / -name x | xargs rm -rf"], ["bash", "find / | xargs ls"], ["bash", "find / | grep x | xargs rm -rf"], ["bash", "find /; ls build | xargs rm -rf"],
  ["powershell", "Get-ChildItem .\\build | Remove-Item -Recurse"], ["powershell", "Get-ChildItem .\\build -ErrorAction SilentlyContinue | Remove-Item -Recurse"], ["powershell", "'build' | Remove-Item -Recurse"], ["powershell", "Get-ChildItem / -Include *.tmp -ErrorAction SilentlyContinue | Remove-Item -Recurse"], ["powershell", "Get-Volume"], ["powershell", "Get-ChildItem / -Filter *.tmp | Remove-Item -Recurse"], ["powershell", "Get-ChildItem / *.tmp | Remove-Item -Recurse"], ["powershell", "Get-ChildItem / | Where-Object Name -eq x | Remove-Item -Recurse"], ["powershell", "Get-ChildItem /; Get-Item build | Remove-Item -Recurse"],
  ["powershell", "Remove-Item build -Recurse"], ["powershell", "Remove-Item $folder -Recurse"], ["powershell", "Get-ChildItem /"],
  ...(windows ? [
    ...["cmd /c", "npx -c"].flatMap((runner) => ["call jest", "call cmd /c npm test", "call cmd /c rd /s /q build","(cd packages\\app && jest)", "call rd /s /q build", "(cd /d D:\\proj && rd /s /q .)"]
      .flatMap((text) => [["bash", `${runner.replace("/c", "//c")} '${text}'`], ["powershell", `${runner} '${text}'`]])),
    ["bash", "npx -c 'rd /s /q build'"], ["powershell", "npx -c 'rd /s /q build'"],
    ["bash", "cmd //c 'rd /s/q build'"],["bash", "cmd //c 'cd /d D:\\proj && rd /s /q .'"], ["bash", "cmd //c 'cd /d D:\\ && rd /s /q proj'"], ["bash", "cmd //c 'rd D:\\'"], ["powershell", "cmd /c 'rd/s/q build'"],
    ["bash", "cmd //c 'D: & rd /s /q build'"], ["bash", "cmd //c 'D: & cd proj & rd /s /q .'"], ["powershell", "cmd /c 'cd D:\\proj & D: & rd /s /q .'"],
    ["bash", "rm -rf D:/proj"], ["bash", "rm -rf /d/proj/*"], ["bash", "cmd //c 'rd /s /q D:\\proj'"], ["bash", "git -C D:/ status"],
    ["powershell", "Remove-Item C:\\work\\x -Recurse"], ["powershell", "Remove-Item D:\\proj -Recurse"], ["powershell", "cmd /c rd /s /q D:\\proj"],
  ] as [Dialect, string][] : []),
];

describe("deleting the root of a drive", () => {
  it.each(REFUSED)("is refused in every mode, over an allow rule: %s %s", (dialect, command) => {
    for (const mode of MODES) {
      for (const context of [{}, { shellExecution: { runsSandboxed: true } }, { headless: true }, { start: COMMAND_LINE }] as Partial<PermissionCheckContext>[]) {
        const result = decide(dialect, command, mode, context);
        expect(result, `${mode} ${JSON.stringify(context)}`).toMatchObject({ decision: "deny", reasonCode: "drive-root-delete", reason: t("shellExecution.driveRootDelete") });
        expect(result.forceModal).toBeUndefined();
      }
    }
  });

  it.each(ORDINARY)("leaves another command to the usual rules: %s %s", (dialect, command) => {
    for (const mode of MODES) expect(decide(dialect, command, mode).reasonCode, mode).not.toBe("drive-root-delete");
  });

  it.runIf(windows)("keeps single files and folders of a project that is a drive root ordinary", () => {
    const drive = realpathSync.native("/").slice(0, 3);
    for (const [dialect, command, refused] of [
      ["bash", "rm -rf *", true], ["bash", "rm -rf .", true], ["powershell", "Remove-Item * -Recurse", true],
      ["bash", "rm -rf build", false], ["bash", "rm x.json", false], ["powershell", "Remove-Item build -Recurse", false],
    ] as [Dialect, string, boolean][]) {
      expect(decide(dialect, command, "allow", {}, drive).reasonCode === "drive-root-delete", command).toBe(refused);
    }
  });
});
