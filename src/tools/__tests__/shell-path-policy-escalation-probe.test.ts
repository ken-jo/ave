import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { cleanupTmpDir, removeLinkOnly } from "../../__tests__/support/tmp-dir-teardown.js";
import { inspectShellPermissionPaths } from "../../permissions/rules/literal-shell-inspection.js";

// Pin the per-check probe name so a link can be planted under it; the existence guard must hold on its own.
const PINNED = "00000000-0000-4000-8000-000000000000";
vi.mock("node:crypto", async importOriginal => ({ ...await importOriginal<typeof import("node:crypto")>(), randomUUID: () => PINNED }));

let root = "";
let project = "";
beforeAll(() => {
  configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false });
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "escalation-probe-")));
  project = join(root, "project");
  mkdirSync(project);
  writeFileSync(join(project, "sentinel"), "");
});
// The link is removed itself before the recursive teardown, which must never walk into its target.
afterAll(async () => {
  removeLinkOnly(join(project, `ave-unresolved-start-${PINNED}`));
  expect(existsSync(join(project, "sentinel"))).toBe(true);
  await cleanupTmpDir(root);
});

it("keeps an unproven start unknown when its probe directory already exists", () => {
  symlinkSync(project, join(project, `ave-unresolved-start-${PINNED}`), process.platform === "win32" ? "junction" : "dir");
  for (const command of ["sudo -i touch notes.txt", "pkexec tee .ssh/authorized_keys", "run0 -u x touch notes.txt"]) {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite, command).toBeDefined();
  }
  // A proven start is not probed.
  expect(inspectShellPermissionPaths("sudo touch notes.txt", project).unknownProtectedWrite).toBeUndefined();
});
