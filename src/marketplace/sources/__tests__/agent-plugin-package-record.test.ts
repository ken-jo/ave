import { expect, it } from "vitest";
import { buildAgentPluginPackageRecord } from "../agent-plugin-package-record.js";
import type { AgentPluginFolderCapture } from "../folder-tree.js";

it("retains the usable projection and exact resource references independently of its input and callers", () => {
  const capture: AgentPluginFolderCapture = {
    files: [
      { path: "plugin.json", data: Buffer.from(JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "bundle",
      })), executable: false },
      { path: "skills/kept/SKILL.md", data: Buffer.from("---\nname: kept\ndescription: Retained skill\n---\nWrite a note."), executable: false },
      { path: "skills/kept/references/note.md", data: Buffer.from("resource"), executable: false },
      { path: "skills/skipped/SKILL.md", data: Buffer.from("invalid"), executable: false },
      { path: "skills/skipped/references/missing.md", data: Buffer.from("excluded"), executable: false },
    ],
    descriptor: null,
    manifest: { listedPath: "plugin.json" },
    evidence: { omissions: [], directories: [] },
    directories: ["skills"],
  };

  const record = buildAgentPluginPackageRecord(capture, null, "marketplace");
  expect(record.diagnostics).toEqual([{ subject: "skills/skipped/SKILL.md", message: "invalid SKILL.md encoding or YAML" }]);
  expect(() => buildAgentPluginPackageRecord(capture, null, "strict"))
    .toThrow("skills/skipped/SKILL.md: invalid SKILL.md encoding or YAML");
  expect(record.entryReferences().skills).toEqual([
    { name: "kept", entry: "skills/kept/SKILL.md", resources: ["skills/kept/references/note.md"] },
  ]);
  expect(record.capturedFiles.map(({ path, role }) => [path, role])).toEqual([
    ["plugin.json", "payload"],
    ["skills/kept/SKILL.md", "payload"],
    ["skills/kept/references/note.md", "payload"],
    ["skills/skipped/SKILL.md", "excluded"],
    ["skills/skipped/references/missing.md", "excluded"],
  ]);
  const manifest = record.installFiles()[0]?.data.toString();
  capture.files[0]?.data.fill(0);
  const exposedFiles = record.installFiles();
  exposedFiles[0]?.data.fill(0);
  record.descriptor().payload.components = null;
  expect(record.installFiles().map(({ path, data }) => [path, data.toString()])).toEqual([
    ["plugin.json", manifest],
    ["skills/kept/SKILL.md", "---\nname: kept\ndescription: Retained skill\n---\nWrite a note."],
    ["skills/kept/references/note.md", "resource"],
  ]);
  expect(record.descriptor().payload.components).toMatchObject({ skills: [{ name: "kept" }] });
});
