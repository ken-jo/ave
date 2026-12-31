import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { setupCommittedAveHome } from "../../__tests__/support/committed-ave-home.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { createAveHomeBoundarySnapshot } from "../ave-home-boundary-snapshot.js";
import { rankMxcFilesystem } from "../mxc-windows.js";
import { getBuiltinShellReadPolicy, protectedReadDenyMatcher } from "../os-sandbox.js";
import { holdJobShellToFolder } from "../own-computer-job-shell.js";
import { writePermissionSettings } from "../permission-settings-store.js";
import { isGrantPathWithin } from "../sandbox-write-policy.js";
import { unattendedShellProfileOf } from "../unattended-lane-registry.js";

withSourceHostResources();
setupCommittedAveHome("ave-job-shell-home-");

let root: string;
let home: string;
let folder: string;
let tools: string;
let modules: string;
let local: string;
let release: (() => void) | undefined;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-job-shell-")));
  home = join(root, "home");
  folder = join(home, "reports");
  tools = join(home, "toolchain", "bin");
  for (const path of [folder, tools]) mkdirSync(path, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  // The layout of Node, whose bin folder only links to programs, and another folder that links elsewhere.
  modules = join(home, "toolchain", "lib", "node_modules");
  local = join(home, ".local", "bin");
  for (const path of [modules, local, join(home, ".local", "lib", "python")]) mkdirSync(path, { recursive: true });
  vi.stubEnv("PATH", [tools, local].join(delimiter));
});
afterEach(() => {
  release?.();
  release = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const policyOf = (sessionId: string) => getBuiltinShellReadPolicy([folder], home, undefined, createAveHomeBoundarySnapshot(sessionId), "mxc");

it.each(["darwin", "linux", "win32"] as const)("gives a job no root the ordinary shell of the same folder has not, on %s", (platform) => {
  release = holdJobShellToFolder("job", folder, platform);
  const ordinary = policyOf("ordinary");
  const job = policyOf("job");
  const denied = protectedReadDenyMatcher(ordinary.denyRead);
  // The containers of macOS and Linux read the whole disk but for their denies; the one of Windows only what it is given.
  const ordinaryReads = (path: string) => platform === "win32"
    ? ordinary.allowRead.some((given) => isGrantPathWithin(path, given)) : denied(path) === undefined;
  expect(job.allowRead).toContain(folder);
  expect(job.allowRead.filter((path) => !ordinaryReads(path))).toEqual([]);
  expect(job.allowRead.filter((path) => path !== folder)).toEqual(platform === "win32" ? [] : [tools, modules, local]);
});

it.runIf(process.platform === "win32")("opens an installed runtime in the closed home folder to a job, without its settings file or anything beside it", () => {
  const runtime = join(home, ".bun", "bin");
  const settings = join(runtime, "bunfig.toml");
  mkdirSync(runtime, { recursive: true });
  for (const file of [settings, join(home, ".bun", "secret")]) writeFileSync(file, "");
  release = holdJobShellToFolder("job", folder, "win32");
  const snapshot = createAveHomeBoundarySnapshot("job");
  const policy = getBuiltinShellReadPolicy([folder, tools, runtime], home, undefined, snapshot, "mxc", [runtime]);
  expect(policy.allowRead).toEqual(expect.arrayContaining([folder, runtime]));
  expect(policy.allowRead).not.toContain(tools);
  const grants = rankMxcFilesystem(shellPolicyModel({
    allowWrite: [folder], allowRead: policy.allowRead, denyRead: [...policy.denyRead, settings], denyWrite: [], protectedFloor: [],
  }));
  expect(grants.readwrite).toEqual([folder]);
  expect(grants.readonly).toEqual([runtime]);
  expect(grants.denied).toEqual(expect.arrayContaining([settings]));
});

it("closes what lies around the folder, such as the home folder it is in, and not what lies in it", async () => {
  const inside = join(folder, "june");
  const project = join(home, "shop-api");
  for (const path of [inside, project]) mkdirSync(path);
  await writePermissionSettings({ additionalDirectories: [folder, inside, project] });
  release = holdJobShellToFolder("job", folder);
  // The profile itself: test folders are temporary ones, which are closed anyway.
  const closed = unattendedShellProfileOf("job")?.readDenyRoots;
  expect(closed).toEqual(expect.arrayContaining([home, root, project]));
  expect(closed).not.toContain(folder);
  expect(closed).not.toContain(inside);
  expect(policyOf("job").allowRead).toContain(folder);
});
