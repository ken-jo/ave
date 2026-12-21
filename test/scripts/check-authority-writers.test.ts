import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const EXISTING_WRITERS = [
  "src/api/tailnet-controller-receipt-store.ts",
  "src/boot/steps/rationale-host-wiring.ts",
  "src/data/settings-store.ts",
  "src/hooks/hook-discovery.ts",
  "src/hooks/hook-source-controller.ts",
  "src/hooks/hook-trust-commands.ts",
  "src/ipc/domains/marketplace-content.ts",
  "src/ipc/domains/workspace.ts",
  "src/main/plugin-auth-partition-store.ts",
  "src/main/routines-store.ts",
  "src/main/skill-approvals-store.ts",
  "src/main/tailnet-pairing-share-store.ts",
  "src/main/tailnet-surface-server.ts",
  "src/main/workflow-run-store.ts",
  "src/main/workflow-template-store.ts",
  "src/marketplace/boot-installs/applied.ts",
  "src/marketplace/content/agent-plugin-data.ts",
  "src/marketplace/content/agent-plugin-hook-runtime.ts",
  "src/marketplace/content/agent-plugin-mcp-runtime.ts",
  "src/marketplace/git/global-config.ts",
  "src/marketplace/migration/run.ts",
  "src/marketplace/resolve/artifact-cache.ts",
  "src/marketplace/service/client.ts",
  "src/marketplace/sources/registry.ts",
  "src/marketplace/sources/sync.ts",
  "src/marketplace/updates/history.ts",
  "src/memory/skill-memory-pending.ts",
  "src/memory/skill-memory-store.ts",
  "src/permissions/egress-grants.ts",
  "src/permissions/permission-settings-store.ts",
  "src/permissions/policy-store.ts",
  "src/permissions/reviewer/verdict-cache.ts",
  "src/permissions/rules/project-rule-files.ts",
  "src/permissions/user-approval-store.ts",
  "src/plugins/marketplace-update-recovery.ts",
  "src/plugins/marketplace.ts",
  "src/plugins/plugin-artifact-store.ts",
  "src/plugins/plugin-contribution-trust.ts",
  "src/plugins/plugin-contributions.ts",
  "src/plugins/plugin-install-receipt.ts",
  "src/plugins/plugin-removal-transaction.ts",
];

const AUTHORITY_WRITER_PROBES = [
  ["src/plugins/dependencies/archive.ts", 'import { open } from "node:fs/promises";', "node:fs/promises: open"],
  ["src/plugins/dependencies/decoder/output.ts", 'import { writeSync } from "node:fs";', "node:fs: writeSync"],
  ["src/marketplace/content/future-cleanup.ts", 'import { rm as discard } from "node:fs/promises"; discard("fixture", { recursive: true });', "in place of rm"],
  ["src/marketplace/sources/future-repair.ts", 'import * as fs from "node:fs/promises"; fs["rename"]("source", "trash");', "in place of rename"],
  ["src/ipc/domains/git-marketplace.ts", 'import { bindAveHomeFiles } from "../../shared/ave-home-authority.js"; bindAveHomeFiles("asset").remove("asset");', "in place of remove"],
  ["src/boot.ts", 'const { unlink: erase } = await import("node:fs/promises"); erase("snapshot");', "in place of unlink"],
  ["src/marketplace/content/future-ledger.ts", 'import { writeFile as replace } from "node:fs/promises"; replace("ledger.json", "{}");', "in place of replace"],
  ["src/marketplace/sources/future-ledger.ts", 'import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js"; writeAuthorityFileAtomicAtPath("ledger.json", "{}");', "in place of writeAuthorityFileAtomicAtPath"],
  ["src/main/future-configuration-effect.ts", 'import { withAveHomeConfigurationWrite as write } from "../shared/ave-home-configuration-access.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-settings-directory.ts", 'import { prepareAppSettingsDirectory } from "../shared/ave-home-authority.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-options.ts", 'import { openFeatureNamespace as open } from "./storage/feature-namespace.js"; const options = { role: "authority" } as const; open("future", undefined, options); import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/shadowed-namespace-role.ts", 'import { openFeatureNamespace as open } from "./storage/feature-namespace.js"; import { writeFileSync } from "node:fs"; const role = "ordinary" as const; function write(role: "authority") { open("future", undefined, { role: role }); writeFileSync("fixture", "value"); }', "node:fs: writeFileSync"],
  ["src/main/shadowed-namespace-options.ts", 'import { openFeatureNamespace as open } from "./storage/feature-namespace.js"; import { writeFileSync } from "node:fs"; const options = { role: "ordinary" } as const; function write(options: { role: "authority" }) { open("future", undefined, (options)); writeFileSync("fixture", "value"); }', "node:fs: writeFileSync"],
  ["src/main/future-namespace-index.ts", 'import * as storage from "./storage/feature-namespace.js"; storage["quarantineAuthorityJson"]("fixture"); import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-barrel.ts", 'export { prepareAppSettingsDirectory as prepare } from "../shared/ave-home-authority.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-barrel-consumer.ts", 'import { prepare } from "./future-authority-barrel.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-star.ts", 'export * from "../shared/ave-home-authority.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-export-namespace.ts", 'export * as effects from "../shared/ave-home-configuration-access.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-dynamic.ts", 'const { prepareAppSettingsDirectory } = await import("../shared/ave-home-authority.js"); import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-side-effect.ts", 'import "../shared/ave-home-configuration-access"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-import-type.ts", 'type Authority = import("../shared/ave-home-authority.js").AveHomeAuthorityEffect; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-import-equals.ts", 'import effects = require("../shared/ave-home-configuration-access.js"); import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-require.ts", 'const effects = require("../shared/ave-home-authority.js"); import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-effect.ts", 'import { bindAveHomeAuthority as admit } from "../shared/ave-home-authority.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-namespace-effect.ts", 'import * as effects from "../shared/ave-home-authority.js"; import { mkdirSync } from "node:fs"; effects.bindAveHomeAuthority("fixture");', "node:fs: mkdirSync"],
  ["src/main/future-publication.ts", 'import { publishAveHomeAuthority as publish } from "../shared/ave-home-authority.js"; import { rename } from "node:fs/promises";', "node:fs/promises: rename"],
  ["src/main/future-namespace-publication.ts", 'import * as effects from "../shared/ave-home-authority.js"; import { unlink } from "node:fs/promises"; effects.publishAveHomeAuthority(() => {}, () => {});', "node:fs/promises: unlink"],
  ["src/main/future-root-move.ts", 'import { bindAveHomeMove } from "../shared/ave-home-authority.js"; import { rmdirSync } from "node:fs";', "node:fs: rmdirSync"],
  ["src/memory/memory-manager.ts", 'import { readAveHomeInputSync } from "../shared/ave-home-trust.js"; import { writeFileSync } from "node:fs";', "node:fs: writeFileSync"],
  ["src/main/future-authority-store.ts", 'import { openFeatureNamespace as open } from "./storage/feature-namespace.js"; import { mkdirSync } from "node:fs"; const namespace = open("future", undefined, { role: "authority" });', "node:fs: mkdirSync"],
  ["src/main/seed-ave-home-docs.ts", 'import { mkdirSync } from "node:fs";', "node:fs: mkdirSync"],
  ["src/main/persona-prompt-store.ts", 'const fs = await import("node:fs/promises");', "node:fs/promises"],
  ["src/permissions/permissions-store.ts", 'const atomic = require("../lib/atomic-file.js");', "atomic-file.js"],
  ["src/plugins/registry.ts", 'export { openWindowsConfigurationDirectory } from "../shared/windows-configuration-handles.js";', "windows-configuration-handles.js"],
  ["src/hooks/hook-discovery.ts", 'const fs = process.getBuiltinModule("node:fs");', "node:fs"],
  ["src/main/plugin-auth-partition-store.ts", 'import { unlink } from "original-fs";', "original-fs: unlink"],
  ["src/permissions/reviewer/verdict-cache.ts", 'import { JsonlRecordFile } from "../../lib/jsonl-record-file.js";', "jsonl-record-file.js: JsonlRecordFile"],
  ["src/marketplace/content/store.ts", 'import { writeFile as install } from "node:fs/promises";', "node:fs/promises: writeFile"],
  ["src/marketplace/content/ledger.ts", 'import { writeFileAtomicAtPath as save } from "../../main/storage/feature-namespace.js";', "feature-namespace.js: writeFileAtomicAtPath"],
  ["src/marketplace/app/mcp-installer.ts", 'import { mkdir as prepare } from "node:fs/promises";', "node:fs/promises: mkdir"],
  ["src/mcp/mcp-manager.ts", 'import { guardAtomicWritePhase as commit } from "../lib/atomic-file.js";', "atomic-file.js: guardAtomicWritePhase"],
] as const;

it("rejects direct, deferred, and re-exported writers at covered authority boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-authority-writer-gate-"));
  const script = fileURLToPath(new URL("../../scripts/check-authority-writers.mjs", import.meta.url));
  try {
    const stubs = EXISTING_WRITERS.map((path) => [path, "export {};"] as const);
    const ordinary = ["src/main/future-ordinary-store.ts", 'import { openFeatureNamespace as open } from "./storage/feature-namespace.js"; const options = { role: "ordinary" } as const; open("future", undefined, options); import { writeFileSync } from "node:fs";'] as const;
    const workBoardFile = "src/main/work-board-store.ts";
    const workBoard = await readFile(new URL(`../../${workBoardFile}`, import.meta.url), "utf8");
    const probes = [...AUTHORITY_WRITER_PROBES,
      [workBoardFile, `${workBoard}\nimport { rmdir as rawRemoval } from "node:fs/promises";`, "node:fs/promises: rmdir"] as const];
    for (const [file, source] of [...stubs, ...probes, ordinary]) {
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
    const diagnostics = result.stderr.trim().split(/\r?\n/);
    const missed = probes.filter(([file, , dependency]) =>
      !diagnostics.some((line) => line.startsWith(`${file}: `) && line.endsWith(dependency)));
    expect(missed.map(([file, , dependency]) => `${file}: ${dependency}`)).toEqual([]);
    expect(diagnostics.filter((line) => line.startsWith(`${workBoardFile}: `))).toHaveLength(1);
    expect(diagnostics.some((line) => line.startsWith(`${ordinary[0]}: `))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
