// A small project with one saved rule, for the tests that run commands in the real isolation.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeAll } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { resetOsSandbox } from "../../../permissions/os-sandbox.js";
import { savedFileDenies } from "../../../permissions/rules/scoped-rule-matcher.js";
import { BashTool } from "../../shell-tools.js";

export const MAC = process.platform === "darwin";
export const DECOMPOSED = "décor/été.txt".normalize("NFD");
export const FILES: readonly string[] = ["open.txt", "sub/secret.txt", "sub/other.md", "sub/deep/secret.txt", "app/[id]/page.txt", "이름/비밀.txt", DECOMPOSED];

/** Ave judges a redirect by its path before the isolation does, so the rows write through a program. */
export const write = (path: string): string => `PATH=/usr/bin:/bin perl -e 'my $p = shift; open(F, ">>", $p) or die "$p: $!\\n"; print F "x"' ${path}`;

/** Whether this computer can isolate a shell. Fails where the cases are required. */
export function requiredIsolation(): { readonly available: boolean } {
  const isolation = { available: true };
  beforeAll(async () => {
    const { platform, support } = await detectNativePosixShellSupport();
    isolation.available = support.state === "available";
    if (!isolation.available && process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
    }
  });
  return isolation;
}

/** A relative rule also holds in a folder with brackets in its name. No absolute rule can spell one. */
export async function withProject(folder: string, body: (project: string, run: (kind: "Read" | "Edit", rule: string, command: string) => ReturnType<BashTool["execute"]>) => Promise<void>): Promise<void> {
  // Some rules name the folder above the project. It holds nothing else, so that no other test's project comes and goes in it.
  const above = realpathSync(mkdtempSync(join(tmpdir(), "ave-above-")));
  const project = mkdtempSync(join(above, folder));
  try {
    for (const file of FILES) {
      mkdirSync(dirname(join(project, file)), { recursive: true });
      writeFileSync(join(project, file), "kept\n");
    }
    symlinkSync("sub/secret.txt", join(project, "link.txt"));
    await initializeRequiredPosixShell({ allowedDomains: [] });
    await body(project, (kind, rule, command) => new BashTool().execute({ command, timeoutSeconds: 30 }, {
      cwd: project, extraAllowedDirectories: [], metadata: {},
      savedFileDenies: savedFileDenies(project, [{ pattern: `${kind}(${rule})`, action: "deny" }]),
    }));
  } finally {
    try { await resetOsSandbox(); } finally { await cleanupTmpDir(above); }
  }
}
