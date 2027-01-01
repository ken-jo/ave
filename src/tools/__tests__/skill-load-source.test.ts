// A skill that Ave ships is part of the app, so reading it is the plain read of the permission decision tree. A text from anyone else asks once per text.
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { SkillApprovalsStore } from "../../main/skill-approvals-store.js";
import { SkillOverlay } from "../../main/skill-overlay.js";
import { SkillStore } from "../../main/skill-store.js";
import { ApprovalGate } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createSkillLoadTool } from "../skill-load.js";

const SHIPPED = resolve(fileURLToPath(new URL("../../..", import.meta.url)), "resources/skills");

describe("who wrote a skill decides whether loading it asks", () => {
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

  const load = async (skillName: string, mode: "strict" | "auto" | "allow", person: boolean, rule?: "deny") => {
    const requestAndWait = vi.fn(async () => ({ choice: "deny-once" as const }));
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
        permissionContext: { trustOrigin: "llm-tool-arg", ...(person ? {} : { ownerUnattended: true, approvalSurface: "unavailable" }) },
      });
      return requestAndWait.mock.calls.length > 0 ? "card" : String(result?.content).startsWith("<ave-skill") ? "loads" : "refused";
    } finally { nobody.disposeAll(); }
  };

  it.each([
    ["shipped, as Ave copied it to its home", "data-summary", "loads", "loads"],
    ["shipped, from the app itself", "xlsx-edit", "loads", "loads"],
    ["shipped, then changed", "email-polish", "card", "refused"],
    ["written in the home folder", "mine", "card", "refused"],
    ["from an installed package", "installed", "card", "refused"],
  ] as const)("%s", async (_source, name, withPerson, withNobody) => {
    for (const mode of ["strict", "auto", "allow"] as const) {
      expect(await load(name, mode, true), `${mode}, person`).toBe(withPerson);
      expect(await load(name, mode, false), `${mode}, nobody`).toBe(withNobody);
    }
  });

  it("asks for a bundle with shipped instructions in a folder that is not the app's: its other files may differ", async () => {
    mkdirSync(join(user, "xlsx-edit"));
    copyFileSync(join(SHIPPED, "xlsx-edit", "SKILL.md"), join(user, "xlsx-edit", "SKILL.md"));
    writeFileSync(join(user, "xlsx-edit", "extra.md"), "other");
    expect(await load("xlsx-edit", "strict", true)).toBe("card");
  });

  it("loads only a shipped skill in an unattended stage", async () => {
    const inStage = (name: string) => turnExtensionPolicyContext.run({ allowExternalHooks: false, unattendedStage: true }, () => load(name, "allow", true));
    for (const name of ["data-summary", "xlsx-edit"]) expect(await inStage(name), name).toBe("loads");
    for (const name of ["email-polish", "mine", "installed", "plugin:someone:skill", "missing"]) expect(await inStage(name), name).toBe("refused");
  });

  it("keeps a deny rule for a shipped skill", async () => {
    expect(await load("data-summary", "allow", true, "deny")).toBe("refused");
  });
});
