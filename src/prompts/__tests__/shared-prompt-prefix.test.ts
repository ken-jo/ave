// Conversations of the same settings share everything up to what their folder adds, so a provider can reuse that prefix.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { discoverProjectAgentsMd } from "../../memory/project-agents-md.js";
import { ensureAveScratchDir } from "../../shared/ave-scratch.js";
import { fixedSystemPromptLength } from "../../shared/system-prompt-tail.js";
import { ToolRegistry } from "../../tools/registry.js";
import { SystemPromptBuilder } from "../system-prompt-builder.js";
import { makePromptMemorySource, viewContextText } from "./test-helpers.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "shared-prefix-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** A conversation with its own profile, temp folder and project folder. */
function conversation(name: string, rules?: string): { system: string; context: string; folder: string } {
  const folder = join(root, name);
  mkdirSync(join(folder, "tmp"), { recursive: true });
  for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, join(folder, "tmp"));
  vi.stubEnv("AVE_HOME", join(folder, "home"));
  expect(ensureAveScratchDir().ok).toBe(true);
  if (rules) writeFileSync(join(folder, "AGENTS.md"), rules);
  const builder = new SystemPromptBuilder({
    memoryManager: makePromptMemorySource({ getProjectAgentsMd: (projectRoot) => discoverProjectAgentsMd(projectRoot, { folderOnly: true }) }),
    toolRegistry: new ToolRegistry(),
  });
  builder.setProjectContext({ projectRoot: folder, projectName: name });
  return { system: builder.build(), context: viewContextText(builder, { sessionId: name }), folder };
}

it("sends the same system prompt from two folders and profiles, with their paths in the turn context", () => {
  const first = conversation("first");
  const second = conversation("second");

  expect(second.system).toBe(first.system);
  for (const { system, context, folder } of [first, second]) {
    expect(system).not.toContain(folder);
    expect(context).toContain(JSON.stringify(join(folder, "home")));
    expect(context).toContain("scratchDirectory");
  }
});

it("puts the project's own instructions after everything two folders share", () => {
  const plain = conversation("plain");
  const first = conversation("first", "Use tabs.");
  const second = conversation("second", "Use spaces.");

  for (const { system } of [first, second]) {
    expect(system.slice(0, fixedSystemPromptLength(system))).toBe(plain.system);
    expect(system.trimEnd().endsWith("</ave-project-agents-context>")).toBe(true);
  }
  expect(fixedSystemPromptLength(plain.system)).toBe(plain.system.length);
  expect(first.system).toContain("Use tabs.");
  expect(first.system).toContain(t("be_systemPromptBuilder.projectAgentsContextProvenance"));
});
