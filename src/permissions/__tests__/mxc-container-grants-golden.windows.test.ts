import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMxcShellRequest, rankMxcFilesystem } from "../mxc-windows.js";
import { buildMxcConfinedChildRequest } from "../mxc-confined-child-request.js";
import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY } from "../../__tests__/support/mxc-supervisor.js";

// D-L5 condition 1: these literals were produced by this same test at f8b5035bea (main before 8b).
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe.runIf(process.platform === "win32")("agent and job container grants stay as on main (D-L5)", () => {
  withSourceHostResources();
  it("serializes the agent shell request filesystem byte-for-byte as before", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-golden-")));
    roots.push(root);
    for (const dir of ["project\\.git", "project\\secrets", "tools", "home"]) mkdirSync(join(root, dir), { recursive: true });
    const grants = rankMxcFilesystem(shellPolicyModel({
      allowWrite: [join(root, "project")], allowRead: [join(root, "tools"), join(root, "home")],
      denyRead: [], denyWrite: [join(root, "project", ".git")], protectedFloor: [join(root, "project", "secrets")],
    }));
    const request = buildMxcShellRequest({
      commandLine: "cmd.exe /d /c exit 0", cwd: join(root, "project"), grants,
      env: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\profile\\AppData\\Local" },
      proxyUrl: "http://127.0.0.1:43210", timeoutMs: 1000,
    });
    expect(JSON.stringify(request.filesystem).split(JSON.stringify(root).slice(1, -1)).join("<root>")).toBe(AGENT_FILESYSTEM);
  });

  it("serializes the holder job request filesystem byte-for-byte as before", () => {
    const request = buildMxcConfinedChildRequest({
      bootstrap: MXC_FIXTURE_BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY,
      command: "C:\\runtime\\runtime.exe", args: ["D:\\staging\\entry.js"],
      cwd: "D:\\staging", home: "D:\\staging\\home", temp: "D:\\staging\\temp",
      grants: { readwrite: ["D:\\staging"], readonly: ["C:\\runtime", "C:\\Windows", MXC_FIXTURE_BOOTSTRAP], denied: ["D:\\staging\\private"] },
      baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\profile\\AppData\\Local" },
      proxyUrl: "http://127.0.0.1:43210",
    });
    expect(JSON.stringify(request.filesystem)).toBe(HOLDER_FILESYSTEM);
  });
});

const AGENT_FILESYSTEM = JSON.stringify({
  readwritePaths: ["<root>\\project"],
  readonlyPaths: ["<root>\\tools", "<root>\\home", "<root>\\project\\.git"],
  deniedPaths: ["<root>\\project\\secrets"],
});
const HOLDER_FILESYSTEM = JSON.stringify({
  readwritePaths: ["D:\\staging"],
  readonlyPaths: ["C:\\runtime", "C:\\Windows", "C:\\Program Files\\Ave\\resources\\windows-job\\x64\\ave-job.exe"],
  deniedPaths: ["D:\\staging\\private"],
  clearPolicyOnExit: true,
});
