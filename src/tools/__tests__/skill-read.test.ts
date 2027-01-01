// Reads require session attribution, an approved overlay entry, and a load-time manifest path.
// Plugin generation drift refuses access; every acquired lease must be released.
import { describe, it, expect, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createSkillReadTool } from "../skill-read.js";
import { SkillStore } from "../../main/skill-store.js";
import { renderSkillReadResult, SkillOverlay } from "../../main/skill-overlay.js";
import type { ToolExecutionContext } from "../base.js";
import type { ActivePluginGeneration } from "../../plugins/plugin-generation-coordinator.js";

function ctx(sessionId = "session-x"): ToolExecutionContext {
  return {
    cwd: process.cwd(),
    extraAllowedDirectories: [],
    metadata: { sessionId },
  } as ToolExecutionContext;
}

// Missing session attribution must refuse access.
function ctxWithoutSession(): ToolExecutionContext {
  return {
    cwd: process.cwd(),
    extraAllowedDirectories: [],
    metadata: {},
  } as ToolExecutionContext;
}

function userSkillDir(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\nbody`);
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "references", "api.md"), "API DOC");
  return dir;
}

function pluginGeneration(generationId: string, pluginVersion: string): ActivePluginGeneration {
  const fingerprint = "f".repeat(64);
  return {
    pluginId: "plugin-one",
    pluginVersion,
    generationId,
    manifestSha256: "1".repeat(64),
    receiptSha256: "2".repeat(64),
    state: {},
    contributions: [
      {
        ownerPluginId: "plugin-one",
        ownerVersion: pluginVersion,
        kind: "skill",
        localId: "checkin",
        path: "skills/checkin",
        fingerprint,
        files: [
          {
            path: "skills/checkin/SKILL.md",
            content: "---\nname: checkin\ndescription: d\n---\nbody",
            sha256: fingerprint,
          },
          {
            path: "skills/checkin/references/policy.md",
            content: "POLICY",
            sha256: "c".repeat(64),
          },
        ],
      },
    ],
  } as unknown as ActivePluginGeneration;
}

describe("skill_read — access control", () => {
  it("refuses a skill that is not loaded in the current turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      userSkillDir(dir, "guide");
      const store = new SkillStore({ userDir: dir });
      const tool = createSkillReadTool({ store, overlay: new SkillOverlay() });
      const r = await tool.execute({ skillName: "guide", resourcePath: "references/api.md" }, ctx());
      expect(r.isError).toBe(true);
      expect(r.output).toContain("skill not read in this conversation session");
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("serves a listed resource of a loaded skill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      userSkillDir(dir, "guide");
      const store = new SkillStore({ userDir: dir });
      const overlay = new SkillOverlay();
      overlay.register("session-x", (await store.load("guide"))!);
      const tool = createSkillReadTool({ store, overlay });
      const r = await tool.execute({ skillName: "guide", resourcePath: "references/api.md" }, ctx());
      expect(r.isError).toBe(false);
      expect(JSON.parse(r.output).content).toBe("API DOC");
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("refuses a path that is not in the manifest captured at load time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      const skillDir = userSkillDir(dir, "guide");
      const store = new SkillStore({ userDir: dir });
      const overlay = new SkillOverlay();
      overlay.register("session-x", (await store.load("guide"))!);
      // Contained files added after load are not part of the approved manifest.
      writeFileSync(join(skillDir, "references", "later.md"), "LATER");
      const tool = createSkillReadTool({ store, overlay });
      const r = await tool.execute({ skillName: "guide", resourcePath: "references/later.md" }, ctx());
      expect(r.isError).toBe(true);
      expect(r.output).toContain("not listed");
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("refuses an invalid selector and a missing session id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      const store = new SkillStore({ userDir: dir });
      const tool = createSkillReadTool({ store, overlay: new SkillOverlay() });
      const bad = await tool.execute({ skillName: "../evil", resourcePath: "x.md" }, ctx());
      expect(bad.isError).toBe(true);
      const noSession = await tool.execute(
        { skillName: "guide", resourcePath: "x.md" },
        ctxWithoutSession(),
      );
      expect(noSession.isError).toBe(true);
      expect(noSession.output).toContain("sessionId");
    } finally {
      await cleanupTmpDir(dir);
    }
  });
});

describe("skill_read — plugin generation binding", () => {
  it("serves a plugin resource and releases the lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      const generation = pluginGeneration("g1", "1.0.0");
      const store = new SkillStore({ userDir: dir });
      store.publishPluginGeneration(generation);
      const overlay = new SkillOverlay();
      overlay.register(
        "session-x",
        store.loadPluginGeneration(generation, "plugin:plugin-one:checkin")!,
      );
      let released = 0;
      const tool = createSkillReadTool({
        store,
        overlay,
        acquirePluginGeneration: async () => ({ generation, release: () => { released += 1; } }),
      });
      const r = await tool.execute(
        { skillName: "plugin:plugin-one:checkin", resourcePath: "references/policy.md" },
        ctx(),
      );
      expect(r.isError).toBe(false);
      expect(JSON.parse(r.output).content).toBe("POLICY");
      expect(released).toBe(1);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("refuses when the live generation drifted from the approved one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      const approved = pluginGeneration("g1", "1.0.0");
      const live = pluginGeneration("g2", "2.0.0");
      const store = new SkillStore({ userDir: dir });
      store.publishPluginGeneration(approved);
      const overlay = new SkillOverlay();
      overlay.register(
        "session-x",
        store.loadPluginGeneration(approved, "plugin:plugin-one:checkin")!,
      );
      let released = 0;
      const tool = createSkillReadTool({
        store,
        overlay,
        acquirePluginGeneration: async () => ({ generation: live, release: () => { released += 1; } }),
      });
      const r = await tool.execute(
        { skillName: "plugin:plugin-one:checkin", resourcePath: "references/policy.md" },
        ctx(),
      );
      expect(r.isError).toBe(true);
      expect(r.output).toContain("generation changed");
      expect(released).toBe(1); // Release the lease even on refusal.
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("refuses a plugin read when no generation accessor is wired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      const generation = pluginGeneration("g1", "1.0.0");
      const store = new SkillStore({ userDir: dir });
      store.publishPluginGeneration(generation);
      const overlay = new SkillOverlay();
      overlay.register(
        "session-x",
        store.loadPluginGeneration(generation, "plugin:plugin-one:checkin")!,
      );
      const tool = createSkillReadTool({ store, overlay });
      const r = await tool.execute(
        { skillName: "plugin:plugin-one:checkin", resourcePath: "references/policy.md" },
        ctx(),
      );
      expect(r.isError).toBe(true);
    } finally {
      await cleanupTmpDir(dir);
    }
  });
});

describe("skill_read — manifest fidelity", () => {
  it("serves a filename containing '&' exactly as the skill_load result renders it", async () => {
    // Keep manifest names literal so Q&A.md cannot become an unauthorized Q&amp;A.md request.
    const dir = mkdtempSync(join(tmpdir(), "ave-skills-"));
    try {
      const skillDir = userSkillDir(dir, "guide");
      writeFileSync(join(skillDir, "references", "Q&A.md"), "QA DOC");
      const store = new SkillStore({ userDir: dir });
      const overlay = new SkillOverlay();
      const loaded = (await store.load("guide"))!;
      overlay.register("session-x", loaded);
      const rendered = renderSkillReadResult(loaded);
      expect(rendered).toContain("references/Q&A.md");
      expect(rendered).not.toContain("Q&amp;A.md");
      const tool = createSkillReadTool({ store, overlay });
      const r = await tool.execute({ skillName: "guide", resourcePath: "references/Q&A.md" }, ctx());
      expect(r.isError).toBe(false);
      expect(JSON.parse(r.output).content).toBe("QA DOC");
    } finally {
      await cleanupTmpDir(dir);
    }
  });
});

it("requires loading before reading a digit-led portable skill in the same conversation", async () => {
  const { createSkillLoadTool } = await import("../skill-load.js");
  const { deriveAgentPluginComponents } = await import("../../marketplace/content/agent-plugin-components.js");
  const store = new SkillStore();
  const files = [
    { path: "plugin.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "1.team" })) },
    { path: "skills/2-review/SKILL.md", data: Buffer.from("---\nname: 2-review\ndescription: Review\nallowed-tools: read\n---\nBody") },
    { path: "skills/2-review/references/guide.md", data: Buffer.from("APPROVED GUIDANCE") },
  ];
  store.setInstalledAgentPlugins([{ name: "1.team", version: "1.0.0",
    content: { kind: "agent-plugin", files, components: deriveAgentPluginComponents(files) } }]);
  const overlay = new SkillOverlay();
  const requestAndWait = vi.fn();
  const load = createSkillLoadTool({ store, overlay,
    approvals: { isApproved: async () => false, approve: async () => {} } as never,
    approvalGate: { requestAndWait } as never, emit: () => {},
  });
  const read = createSkillReadTool({ store, overlay });
  const skillName = "agent-plugin:1.team:2-review";
  const input = { skillName, resourcePath: "references/guide.md" };
  expect((await read.execute(input, ctx())).isError).toBe(true);
  expect((await load.execute({ skillName }, ctx())).isError).toBe(false);
  expect(requestAndWait).not.toHaveBeenCalled();
  expect(await read.execute(input, ctx())).toMatchObject({ isError: false, output: expect.stringContaining("APPROVED GUIDANCE") });
  expect((await read.execute(input, ctx("other"))).isError).toBe(true);
});
