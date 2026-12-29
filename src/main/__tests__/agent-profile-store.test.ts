import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { AgentProfileStore } from "../agent-profile-store.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

vi.mock("node:fs/promises", async original => ({ ...await original<typeof fs>() }));

describe("AgentProfileStore", () => {
  it("uses the last user alias in catalog order before an installed package", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-agents-"));
    try {
      const userDir = join(dir, "user");
      mkdirSync(userDir);
      writeFileSync(join(userDir, "a.md"), "---\nname: reviewer\n---\nFirst");
      writeFileSync(join(userDir, "b.md"), "---\nname: reviewer\n---\nLast");
      writeFileSync(join(dir, "AGENTS.md"), "---\nname: reviewer\n---\nPackage");
      const store = new AgentProfileStore({ userDir });
      store.setInstalledPackages([{ name: "reviewer", dir }]);
      const reviewer = await store.load("reviewer");
      expect(reviewer?.body).toBe("Last");
      expect(await store.list()).toEqual([reviewer]);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("checks only the requested package and revalidates its declared name on each load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-agents-"));
    const realpath = vi.spyOn(fs, "realpath");
    try {
      const store = new AgentProfileStore({ userDir: join(dir, "user") });
      const unrelated = join(dir, "unrelated");
      store.setInstalledPackages([{ name: "other", dir: unrelated }, { name: "reviewer", dir }]);
      const file = join(dir, "AGENTS.md");
      writeFileSync(file, "---\nname: reviewer\n---\nPackage");
      expect((await store.load("reviewer"))?.body).toBe("Package");
      writeFileSync(file, "---\nname: other\n---\nChanged");
      expect(await store.load("reviewer")).toBeNull();
      expect(await store.load("unknown")).toBeNull();
      expect(realpath).toHaveBeenCalledWith(dir);
      expect(realpath).not.toHaveBeenCalledWith(unrelated);
    } finally {
      realpath.mockRestore();
      await cleanupTmpDir(dir);
    }
  });

  it("loads flat markdown agent profiles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-agents-"));
    try {
      writeFileSync(
        join(dir, "reviewer.md"),
        "---\nname: reviewer\ndescription: Reviews changes\ntools: [web_search, skill_list]\ntriggers: [review]\nmodel: inherit\nmode: subagent\n---\nYou review code without editing.",
        "utf-8",
      );
      const store = new AgentProfileStore({ userDir: dir });
      const agent = await store.load("reviewer");
      expect(agent?.description).toBe("Reviews changes");
      expect(agent?.sourceTools).toEqual(["web_search", "skill_list"]);
      expect(agent?.triggers).toEqual(["review"]);
      expect(agent?.model).toBe("inherit");
      expect(agent?.mode).toBe("subagent");
      expect(agent?.body).toContain("without editing");
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("packages built-in staff-perspective profiles (executor, researcher, planner, explorer)", async () => {
    // resources/agents/*.md is the seed source copied into ~/.ave/agents/ on first boot. Loading via AgentProfileStore against the resources directory
    // exercises the same parser the runtime uses, catching frontmatter regressions before the file ever lands on a user disk.
    const here = fileURLToPath(new URL(".", import.meta.url));
    const repoRoot = resolve(here, "../../..");
    const resourcesAgentsDir = join(repoRoot, "resources", "agents");
    const store = new AgentProfileStore({ userDir: resourcesAgentsDir });
    const all = await store.list();
    const names = all.map((a) => a.name).sort();
    expect(names).toEqual(
      ["executor", "explorer", "planner", "researcher"].sort(),
    );
    for (const profile of all) {
      expect(profile.description.length).toBeGreaterThan(0);
      expect(profile.body.length).toBeGreaterThan(0);
      expect(profile.model).toBeDefined();
    }
  });

  it("loads directory profiles from <name>/AGENTS.md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ave-agents-"));
    try {
      mkdirSync(join(dir, "explorer"), { recursive: true });
      writeFileSync(
        join(dir, "explorer", "AGENTS.md"),
        "---\nname: explorer\ndescription: Read-only repo lookup\ntools: [agent_list]\n---\nMap files and report evidence.",
        "utf-8",
      );
      const store = new AgentProfileStore({ userDir: dir });
      const agent = await store.load("explorer");
      expect(agent?.description).toBe("Read-only repo lookup");
      expect(agent?.sourceTools).toEqual(["agent_list"]);
      expect(agent?.body).toContain("Map files");
    } finally {
      await cleanupTmpDir(dir);
    }
  });
});
