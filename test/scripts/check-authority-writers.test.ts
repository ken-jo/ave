import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const EXISTING_WRITERS = [
  "src/data/settings-store.ts",
  "src/hooks/hook-source-controller.ts",
  "src/hooks/hook-trust-commands.ts",
  "src/ipc/domains/workspace.ts",
  "src/marketplace/sources/registry.ts",
  "src/marketplace/sources/sync.ts",
  "src/permissions/permission-settings-store.ts",
  "src/permissions/policy-store.ts",
  "src/plugins/plugin-artifact-store.ts",
];

const AUTHORITY_WRITER_PROBES = [
  ["src/marketplace/content/store.ts", 'import { writeFile as install } from "node:fs/promises";', "node:fs/promises: writeFile"],
  ["src/marketplace/content/ledger.ts", 'import { writeFileAtomicAtPath as save } from "../../main/storage/feature-namespace.js";', "feature-namespace.js: writeFileAtomicAtPath"],
  ["src/marketplace/app/mcp-installer.ts", 'import { mkdir as prepare } from "node:fs/promises";', "node:fs/promises: mkdir"],
  ["src/mcp/mcp-manager.ts", 'import { guardAtomicWritePhase as commit } from "../lib/atomic-file.js";', "atomic-file.js: guardAtomicWritePhase"],
] as const;

it("rejects raw writers at each marketplace content and MCP authority boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-authority-writer-gate-"));
  const script = fileURLToPath(new URL("../../scripts/check-authority-writers.mjs", import.meta.url));
  try {
    const stubs = EXISTING_WRITERS.map((path) => [path, "export {};"] as const);
    for (const [file, source] of [...stubs, ...AUTHORITY_WRITER_PROBES]) {
      const target = join(root, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source);
    }
    const result = spawnSync(process.env.AVE_TEST_NODE_EXEC_PATH ?? process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    for (const [file, , dependency] of AUTHORITY_WRITER_PROBES) {
      expect(result.stderr.split(/\r?\n/).some((line) => line.startsWith(`${file}: `) && line.endsWith(dependency))).toBe(true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
