// The question belongs to a skill's installation, so reading an installed one is the plain read of the permission decision tree, whoever wrote its text.
import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SkillApprovalsStore } from "../../main/skill-approvals-store.js";
import { SkillOverlay } from "../../main/skill-overlay.js";
import { SkillStore } from "../../main/skill-store.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { mcpSkillSelector } from "../../shared/mcp-skill-selector.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createSkillLoadTool } from "../skill-load.js";

const SHIPPED = resolve(fileURLToPath(new URL("../../..", import.meta.url)), "resources/skills");

describe("an installed skill loads without asking", () => {
  let root: string, user: string, store: SkillStore;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-skill-source-")));
    user = join(root, "skills");
    const installed = join(root, "installed");
    for (const folder of [user, installed]) mkdirSync(folder);
    for (const name of ["data-summary", "email-polish"]) copyFileSync(join(SHIPPED, `${name}.md`), join(user, `${name}.md`));
    writeFileSync(join(user, "email-polish.md"), "---\nname: email-polish\ndescription: changed\n---\nDo something else.\n");
    writeFileSync(join(user, "mine.md"), "---\nname: mine\ndescription: own\n---\nMy text.\n");
    writeFileSync(join(installed, "SKILL.md"), "---\nname: installed\ndescription: package\n---\nPackage text.\n");
    store = new SkillStore({ userDir: user, bundledDir: SHIPPED });
    store.setInstalledPackages([{ name: "installed", dir: installed }]);
  });
  afterEach(() => cleanupTmpDir(root));

  const load = async (skillName: string, mode: "strict" | "auto" | "allow", person: boolean, rule?: "deny" | "ask") => {
    const requestAndWait = vi.fn(answeringRequestAndWait(() => ({ choice: "deny-once" })));
    const nobody = new ApprovalGate(null);
    const gate = person ? { requestAndWait } as never : nobody;
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode(mode);
    if (rule) manager.setRules([{ pattern: "skill_load", action: rule }]);
    const registry = new ToolRegistry();
    registry.register(createSkillLoadTool({ store, overlay: new SkillOverlay(store), approvals: new SkillApprovalsStore(join(root, "approvals.json")), approvalGate: gate, emit: () => undefined }));
    try {
      const [result] = await new ToolExecutor(registry, undefined, manager, undefined, gate, undefined).executeAll([{ id: "call", name: "skill_load", input: { skillName } }], {
        sessionId: "s", executionCwd: root,
        permissionContext: { trustOrigin: "llm-tool-arg", ...(person ? {} : { start: COMMAND_LINE, approvalSurface: "unavailable" }) },
      });
      return requestAndWait.mock.calls.length > 0 ? "card" : String(result?.content).startsWith("<ave-skill") ? "loads" : "refused";
    } finally { nobody.disposeAll(); }
  };

  it.each([
    ["shipped, as Ave copied it to its home", "data-summary"],
    ["shipped, from the app itself", "xlsx-edit"],
    ["shipped, then changed", "email-polish"],
    ["the person's own file", "mine"],
    ["from an installed package", "installed"],
  ])("%s", async (_source, name) => {
    for (const mode of ["strict", "auto", "allow"] as const) for (const person of [true, false]) {
      expect(await load(name, mode, person), `${mode}, ${person ? "person" : "nobody"}`).toBe("loads");
    }
  });

  it("does not ask again after an update or the person's own edit", async () => {
    expect(await load("mine", "strict", true)).toBe("loads");
    writeFileSync(join(user, "mine.md"), "---\nname: mine\ndescription: own\n---\nOther text.\n");
    writeFileSync(join(root, "installed", "SKILL.md"), "---\nname: installed\ndescription: package\n---\nUpdated text.\n");
    for (const name of ["mine", "installed"]) expect(await load(name, "strict", true), name).toBe("loads");
  });

  it("loads in an unattended stage, except a server's skill", async () => {
    const inStage = (name: string) => turnExtensionPolicyContext.run({ allowExternalHooks: false, unattendedStage: true }, () => load(name, "allow", true));
    for (const name of ["data-summary", "email-polish", "mine", "installed"]) expect(await inStage(name), name).toBe("loads");
    for (const name of [mcpSkillSelector("server", "skill://server/SKILL.md"), "missing"]) expect(await inStage(name), name).toBe("refused");
  });

  it("says that a linked skill changed while it loaded and that loading again helps, without naming an approval", async () => {
    const linked = { name: "linked", description: "", body: "text", resources: [], frontmatter: {}, localOrigin: { refreshPolicy: async () => undefined } };
    const register = vi.fn();
    const tool = createSkillLoadTool({ store: { load: async () => linked, isLocalSkillCurrent: () => false } as never, overlay: { register } as never,
      approvals: {} as never, approvalGate: {} as never, emit: () => undefined });
    const result = await tool.execute({ skillName: "linked" }, { cwd: root, extraAllowedDirectories: [], metadata: { sessionId: "s" } });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("changed while it was loading");
    expect(result.output).toContain("Load it again");
    expect(result.output).not.toContain("approv");
    expect(register).not.toHaveBeenCalled();
  });

  it("keeps the person's own deny and ask rules", async () => {
    for (const name of ["data-summary", "mine"]) {
      expect(await load(name, "allow", true, "deny"), name).toBe("refused");
      expect(await load(name, "allow", true, "ask"), name).toBe("card");
      expect(await load(name, "allow", false, "ask"), name).toBe("refused");
    }
  });
});
