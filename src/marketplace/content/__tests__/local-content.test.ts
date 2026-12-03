import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLocalCandidate, openLocalFolder } from "../local-content-capture.js";
import { LocalContent } from "../local-content.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import { SkillStore } from "../../../main/skill-store.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { policySource } from "../../__tests__/fixtures/policy.js";

let fixture: string;

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "ave-local-content-")));
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

describe("local content capture", () => {
  it("binds each plugin reload to one package record and its captured bytes", async () => {
    const root = join(fixture, "my-package");
    const skill = join(root, "skills", "review");
    await mkdir(skill, { recursive: true });
    await writeFile(join(root, "plugin.json"), JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "my-package", version: "1.0.0", description: "Example" }));
    const entry = join(skill, "SKILL.md");
    await writeFile(entry, "---\nname: review\ndescription: Review code\n---\nFirst edit");
    const first = await captureLocalCandidate(await openLocalFolder(root), "mixed");
    await writeFile(entry, "---\nname: review\ndescription: Review code\n---\nSecond edit");
    const second = await captureLocalCandidate(await openLocalFolder(root), "mixed");
    if (first?.kind !== "plugin" || second?.kind !== "plugin") throw new Error("Expected captured plugins");
    expect(first.record.recordDigest).not.toBe(second.record.recordDigest);
    expect(first.record.installFiles().find((file) => file.path.endsWith("SKILL.md"))?.data.toString()).toContain("First edit");
    expect(second.record.installFiles().find((file) => file.path.endsWith("SKILL.md"))?.data.toString()).toContain("Second edit");
  });

  it("captures a standalone skill through a directory link and refuses escaping resources", async () => {
    const root = join(fixture, "review");
    await mkdir(root);
    await writeFile(join(root, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nReview changes");
    const alias = join(fixture, "alias");
    await symlink(root, alias, "junction");
    const captured = await captureLocalCandidate(await openLocalFolder(alias), "skills");
    expect(captured).toMatchObject({ kind: "skill", body: "Review changes", name: "review" });
    await writeFile(join(fixture, "outside.md"), "Outside");
    await symlink(join(fixture, "outside.md"), join(root, "escape.md"), "file");
    await expect(captureLocalCandidate(await openLocalFolder(alias), "skills")).rejects.toThrow(/outside|symbolic/u);
  });
});

describe("local content publication", () => {
  it("keeps the running turn on its captured text and closes reads at unlink", async () => {
    const home = join(fixture, "profile");
    vi.stubEnv("AVE_HOME", home);
    const root = join(fixture, "review");
    await mkdir(root);
    const entry = join(root, "SKILL.md");
    const save = (body: string) => writeFile(entry, `---\nname: review\ndescription: Review code\n---\n${body}`);
    await save("First edit");
    await writeFile(join(root, "guide.md"), "First resource");
    const activity = createConversationActivityCoordinator();
    const skills = new SkillStore({ userDir: join(home, "skills") });
    const runtime = new LocalContent({
      activity, skills,
      agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
      policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    });
    try {
      const linked = await runtime.add(root, "mixed");
      const selector = skills.listCatalogSync()[0]?.name;
      if (!selector) throw new Error("Linked skill is missing");
      const first = await skills.load(selector);
      if (!first?.agentPluginOwner) throw new Error("Linked skill owner is missing");
      const owner = first.agentPluginOwner;
      expect(first.body).toBe("First edit");
      expect(first.localOrigin?.isCurrent()).toBe(true);
      let finish!: () => void;
      const turn = activity.trackTurn(() => new Promise<void>((resolve) => { finish = resolve; }));
      await save("Second edit");
      await writeFile(join(root, "guide.md"), "Second resource");
      await runtime.reload();
      expect((await skills.load(selector))?.body).toBe("First edit");
      expect(skills.readAgentPluginResource(selector, owner, "guide.md")?.content).toBe("First resource");
      finish();
      await turn;
      expect((await skills.load(selector))?.body).toBe("Second edit");
      expect(() => skills.readAgentPluginResource(selector, owner, "guide.md")).toThrow(/changed/u);
      const detaching = runtime.detach(linked.id);
      expect(await skills.load(selector)).toBeNull();
      await detaching;
    } finally {
      runtime.close();
      vi.unstubAllEnvs();
    }
  });
});

it("watches project skill edits and withholds them from other workspaces", async () => {
  const home = join(fixture, "profile");
  vi.stubEnv("AVE_HOME", home);
  const workspace = join(fixture, "project");
  const root = join(workspace, ".agents", "skills", "review");
  await mkdir(root, { recursive: true });
  const entry = join(root, "SKILL.md");
  const save = (body: string) => writeFile(entry, `---\nname: review\ndescription: Review code\n---\n${body}`);
  await save("Initial edit");
  const skills = new SkillStore({ userDir: join(home, "skills") });
  let workspaceAllowed = true;
  const runtime = new LocalContent({
    activity: createConversationActivityCoordinator(), skills,
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    workspaceAllowed: (path) => path === workspace && workspaceAllowed,
  });
  try {
    expect(skills.listCatalogSync(workspace)).toEqual([]);
    const source = await runtime.add(join(workspace, ".agents", "skills"), "skills", { workspace, automatic: true });
    expect(source.scope).toBe("project");
    expect(skills.listCatalogSync()).toEqual([]);
    const selector = skills.listCatalogSync(workspace)[0]?.name;
    if (!selector) throw new Error("Project skill is missing");
    expect(await skills.load(selector, fixture)).toBeNull();
    expect((await skills.load(selector, workspace))?.body).toBe("Initial edit");
    await save("First change");
    await vi.waitFor(async () => expect((await skills.load(selector, workspace))?.body).toBe("First change"));
    await save("Second change");
    await vi.waitFor(async () => expect((await skills.load(selector, workspace))?.body).toBe("Second change"));
    workspaceAllowed = false;
    expect(await skills.load(selector, workspace)).toBeNull();
  } finally {
    runtime.close();
    vi.unstubAllEnvs();
  }
});
