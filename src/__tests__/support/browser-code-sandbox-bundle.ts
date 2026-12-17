import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { CODE_SANDBOX_CHILD_FILE } from "../../main/browser/browser-code-sandbox-protocol.js";
import { buildMainBoundaryBundle, repositoryRoot } from "../../plugins/isolation/__tests__/child-entry-bundle.js";

export async function buildBrowserCodeSandboxChild(outdir: string): Promise<void> {
  await buildMainBoundaryBundle({
    entryPoints: { "browser-code-sandbox-child": join(repositoryRoot(), "src/main/browser/browser-code-sandbox-child-main.ts") },
    outdir,
    splitting: false,
  });
  copyFileSync(join(outdir, "browser-code-sandbox-child.mjs"), join(outdir, CODE_SANDBOX_CHILD_FILE));
}
