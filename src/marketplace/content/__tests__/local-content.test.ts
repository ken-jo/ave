import { execFileSync } from "node:child_process";
import { ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { FSWatcher, WatchListener, WatchOptions } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { captureLocalCandidate, captureLocalExtensionBuild, openLocalFolder } from "../local-content-capture.js";
import { AGENT_PLUGINS_SCHEMA_URL, AVE_EXTENSION_NAMESPACE } from "../../../plugins/public-contract.js";
import { LocalContent } from "../local-content.js";
import { FolderTree } from "../../sources/folder-tree.js";
import { createConversationSurfaceRuntime } from "../../../engine/conversation-surface-runtime.js";
import { createConversationActivityCoordinator } from "../../../engine/conversation-activity-coordinator.js";
import { SkillStore } from "../../../main/skill-store.js";
import { SkillOverlay } from "../../../main/skill-overlay.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { policyLoad, policySource } from "../../__tests__/fixtures/policy.js";
import { LocalExtensionExecution } from "../local-extension-execution.js";
import { PluginArtifactStore } from "../../../plugins/plugin-artifact-store.js";
import { assertLocalExtensionStart, PluginContributionTrustStore, type LocalExtensionStartBinding } from "../../../plugins/plugin-contribution-trust.js";
import { resolveBundledArgv } from "../../../plugins/resolve-bundled-argv.js";
import { ExtensionStartConsentRequiredError, listPendingExtensionStarts, pluginChildStartKey } from "../../../permissions/extension-start-consent.js";
import { localExtensionPrincipal } from "../../../shared/local-extension-principal.js";

const watched = new Map<string, FSWatcher>();
let controlledWatchPath: string | undefined;

class ControlledWatcher extends EventEmitter implements FSWatcher {
  close(): void { this.emit("close"); }
  ref(): this { return this; }
  unref(): this { return this; }
}

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    watch(path: string, options: WatchOptions, listener: WatchListener<string>) {
      const watcher = path === controlledWatchPath
        ? new ControlledWatcher().on("change", listener)
        : actual.watch(path, { ...options, encoding: "utf8" }, listener);
      watched.set(path, watcher);
      watcher.once("close", () => {
        if (watched.get(path) === watcher) watched.delete(path);
      });
      return watcher;
    },
  };
});

let fixture: string;

withSourceHostResources();

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "ave-local-content-")));
});

afterEach(async () => {
  watched.clear();
  await rm(fixture, { recursive: true, force: true });
});

describe("local content capture", () => {
  it("captures a native artifact of self-contained build size while retaining text limits", async () => {
    const root = join(fixture, "native");
    const binary = join(root, "plugin.bin");
    await mkdir(root);
    await writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "native", version: "1.0.0", description: "Native build",
      extensions: { [AVE_EXTENSION_NAMESPACE]: {
        displayName: "Native", process: { command: "./plugin.bin" }, tools: [],
        requires: { minAppVersion: "0.14.0", hostProtocol: "5" },
      } },
    }));
    await writeFile(binary, "");
    await truncate(binary, 63_446_114);
    for (let index = 0; index < 258; index++) await writeFile(join(root, `build-resource-${index}`), "");
    const capture = await captureLocalCandidate(await openLocalFolder(root), "plugins");
    expect(capture?.kind).toBe("extension");
    if (capture?.kind !== "extension") throw new Error("Expected an extension capture");
    expect(capture.files).toHaveLength(260);
    expect(capture.files.find(({ path }) => path === "plugin.bin")?.data.length).toBe(63_446_114);

    const skill = join(fixture, "review");
    await mkdir(skill);
    const markdown = join(skill, "SKILL.md");
    await writeFile(markdown, "---\nname: review\ndescription: Review code\n---\n");
    await truncate(markdown, 8_650_753);
    await expect(captureLocalCandidate(await openLocalFolder(skill), "skills")).rejects.toMatchObject({
      code: "CONTENT_RULE_VIOLATION", detail: { reason: "limit", path: "SKILL.md" },
    });
  });

  it("produces two extension captures at the same version without changing the earlier bytes", async () => {
    const root = join(fixture, "extension");
    const payload = join(root, "dist", "main.js");
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "sample-build", version: "1.0.0", description: "Sample build",
      extensions: { [AVE_EXTENSION_NAMESPACE]: { displayName: "Sample Build", entry: "dist/main.js", tools: [] } },
    }));
    await writeFile(payload, "first");
    const first = await captureLocalExtensionBuild(await openLocalFolder(root));
    await writeFile(payload, "next");
    const next = await captureLocalExtensionBuild(await openLocalFolder(root));
    expect(first).toMatchObject({ name: "sample-build", version: "1.0.0" });
    expect(next).toMatchObject({ name: "sample-build", version: "1.0.0" });
    expect(first?.digest).not.toBe(next?.digest);
    expect(first?.files.find(({ path }) => path === "dist/main.js")?.data.toString()).toBe("first");
    expect(next?.files.find(({ path }) => path === "dist/main.js")?.data.toString()).toBe("next");
  });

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

  it("follows contained links and refuses links outside standalone skills", async () => {
    const root = join(fixture, "review");
    await mkdir(root);
    await writeFile(join(root, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nReview changes");
    const alias = join(fixture, "alias");
    await symlink(root, alias, "junction");
    const guide = join(root, "guide");
    await mkdir(guide);
    await writeFile(join(guide, "steps.md"), "Inside");
    await symlink(guide, join(root, "references"), "junction");
    const captured = await captureLocalCandidate(await openLocalFolder(alias), "skills");
    expect(captured).toMatchObject({ kind: "skill", body: "Review changes", name: "review",
      files: expect.arrayContaining([expect.objectContaining({ path: "references/steps.md", data: Buffer.from("Inside") })]),
    });
    const outside = join(fixture, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "guide.md"), "Outside");
    await symlink(outside, join(root, "escape"), "junction");
    await expect(captureLocalCandidate(await openLocalFolder(alias), "skills")).rejects.toThrow(/outside|symbolic/u);
  });
});

describe("local content publication", () => {
  async function writeBuild(root: string, program: string) {
    await mkdir(root);
    await writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "local-build", description: "Local build", version: "1.0.0",
      extensions: { [AVE_EXTENSION_NAMESPACE]: { displayName: "Local Build", entry: "entry.mjs", tools: [] } },
    }));
    await writeFile(join(root, "entry.mjs"), program);
  }

  function linkedExtensions(home: string) {
    const activity = createConversationActivityCoordinator();
    const store = new PluginArtifactStore({ installRoot: join(home, "plugins"), cacheRoot: join(home, "cache") });
    let admitted: LocalExtensionStartBinding | undefined;
    const activateLocalArtifact = vi.fn(async (input: { localCapture: LocalExtensionStartBinding; assertPublicationAllowed(): void }) => {
      assertLocalExtensionStart(input.localCapture);
      input.assertPublicationAllowed();
      await input.localCapture.capture.verify();
      const displaced = admitted;
      admitted = input.localCapture;
      await displaced?.capture.release();
      return { result: undefined, completion: Promise.resolve(), retirement: Promise.resolve(), retirementDeferred: false };
    });
    const retireLocalArtifact = vi.fn(async () => {
      await admitted?.capture.release();
      admitted = undefined;
    });
    const extensions = new LocalExtensionExecution(store, {
      activateLocalArtifact, retireLocalArtifact,
      getRuntimeGenerationProjection: () => admitted ? { localCapture: admitted } as never : undefined,
    }, activity, new PluginContributionTrustStore("extensionEntry"), () => undefined, (_name, run) => run());
    const content = new LocalContent({
      activity, extensions, skills: new SkillStore({ userDir: join(home, "skills") }),
      prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
      agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    });
    return { content, extensions, activateLocalArtifact, retireLocalArtifact, current: () => admitted };
  }

  it("asks for approval again when an unconfined linked worker's live input or entry changes", async () => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await mkdir(join(root, "review"), { recursive: true });
    const writeManifest = (entry: string) => writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "local-build", description: "Local build", version: "1.0.0",
      extensions: { [AVE_EXTENSION_NAMESPACE]: {
        displayName: "Local Build", entry, tools: [],
        skills: [{ id: "review", path: "review" }], prompts: [{ id: "check", path: "check.md" }],
      } },
    }));
    await writeManifest("entry.mjs");
    await writeFile(join(root, "entry.mjs"), [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const [, , root, relativePath] = process.argv;',
      'process.stdout.write(readFileSync(join(root, relativePath), "utf8"));',
    ].join("\n"));
    await writeFile(join(root, "next.mjs"), 'process.stdout.write("new entry");');
    const skill = "---\nname: review\ndescription: Review builds\n---\nReview changes";
    await writeFile(join(root, "review", "SKILL.md"), skill);
    const livePrompt = join(root, "check.md");
    const prompt = "---\nname: check\nkind: template\ndescription: Check the build\n---\n";
    await writeFile(livePrompt, `${prompt}Check changes`);
    const { content, extensions, retireLocalArtifact, current } = linkedExtensions(home);
    const confirm = vi.fn(async () => true);
    try {
      await content.add(root, "plugins");
      const first = (await content.reload())[0]?.extensionBuilds?.[0];
      if (!first) throw new Error("Local extension review is missing");
      await content.decideExtension(first.id, { kind: "extension", digest: first.digest, action: "use" }, undefined, confirm);
      const admitted = current();
      if (!admitted) throw new Error("Local extension was not admitted");
      await admitted.capture.verify();
      const packageRoot = admitted.capture.pluginRoot;
      const readWorkerInput = (inputRoot: string, relativePath: string) => execFileSync(
        process.execPath, [join(packageRoot, "entry.mjs"), inputRoot, relativePath], { encoding: "utf8" },
      );
      expect(readWorkerInput(packageRoot, "review/SKILL.md")).toBe(skill);
      expect(readWorkerInput(root, "check.md")).toBe(`${prompt}Check changes`);
      expect((await content.reload())[0]?.extensionBuilds).toEqual([{ ...first, active: true }]);
      expect(confirm).toHaveBeenCalledOnce();

      await writeFile(livePrompt, `${prompt}Check the new changes`);
      expect(readWorkerInput(root, "check.md")).toBe(`${prompt}Check the new changes`);
      expect(readWorkerInput(packageRoot, "check.md")).toBe(`${prompt}Check changes`);
      const changedPrompt = (await content.reload())[0]?.extensionBuilds?.[0];
      if (!changedPrompt) throw new Error("Updated prompt review is missing");
      expect(changedPrompt.active).toBe(false);
      expect(changedPrompt.digest).not.toBe(first.digest);
      expect(current()).toBeUndefined();
      expect(retireLocalArtifact).toHaveBeenCalledOnce();
      await content.decideExtension(changedPrompt.id, { kind: "extension", digest: changedPrompt.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(2);

      await writeManifest("next.mjs");
      const changed = (await content.reload())[0]?.extensionBuilds?.[0];
      if (!changed) throw new Error("Updated extension review is missing");
      expect(changed.active).toBe(false);
      expect(changed.digest).not.toBe(changedPrompt.digest);
      expect(retireLocalArtifact).toHaveBeenCalledTimes(2);
      confirm.mockResolvedValueOnce(false);
      await content.decideExtension(changed.id, { kind: "extension", digest: changed.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(3);
      expect(current()).toBeUndefined();
      expect(content.list()[0]?.extensionBuilds?.[0]?.active).toBe(false);
      await content.decideExtension(changed.id, { kind: "extension", digest: changed.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(4);
      const replacement = current();
      ok(replacement);
      expect(replacement.capture.receipt.artifactSha256).toBe(changed.digest);
      expect(execFileSync(process.execPath, [join(replacement.capture.pluginRoot, "next.mjs")], { encoding: "utf8" })).toBe("new entry");
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("seals .bin in the receipt and re-asks on Reload before staging the edited input for use", async () => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await writeBuild(root, "entry");
    const shim = "node_modules/.bin/local-tool.cmd";
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, shim), "reviewed shim");
    const { content, extensions, current, activateLocalArtifact } = linkedExtensions(home);
    const confirm = vi.fn(async () => true);
    try {
      const source = await content.add(root, "plugins");
      const first = (await content.reload())[0]?.extensionBuilds?.[0];
      ok(first);
      await content.decideExtension(first.id, { kind: "extension", digest: first.digest, action: "use" }, undefined, confirm);
      const admitted = current();
      ok(admitted);
      const stage = admitted.capture;
      expect(JSON.parse(stage.receiptRaw).files).toContainEqual({ path: shim, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
      expect(await readFile(join(stage.pluginRoot, shim), "utf8")).toBe("reviewed shim");
      await writeFile(join(root, shim), "edited shim");
      expect(await readFile(join(stage.pluginRoot, shim), "utf8")).toBe("reviewed shim");
      const changed = (await content.reload())[0]?.extensionBuilds?.[0];
      ok(changed);
      expect(changed.digest).not.toBe(first.digest);
      expect(changed.active).toBe(false);
      expect(current()).toBeUndefined();
      await content.decideExtension(changed.id, { kind: "extension", digest: changed.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(2);
      const replacement = current();
      ok(replacement);
      expect(await readFile(join(replacement.capture.pluginRoot, shim), "utf8")).toBe("edited shim");

      const outside = join(fixture, "outside.cmd");
      await writeFile(outside, "external bytes");
      await link(outside, join(root, "node_modules", ".bin", "unsealable.cmd"));
      const refused = (await content.reload())[0];
      expect(refused?.warning).toContain("hard-linked file");
      expect(refused?.extensionBuilds ?? []).toEqual([]);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(activateLocalArtifact).toHaveBeenCalledTimes(2);
      await content.detach(source.id);
      expect(current()).toBeUndefined();
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it.each(["retry", "Reload", "unlink", "revoke"] as const)("uses the reviewed deferred payload for %s", async action => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await writeBuild(root, "reviewed bytes");
    const { content, extensions, current, activateLocalArtifact } = linkedExtensions(home);
    const decide = vi.fn(async () => true);
    let key: string | undefined;
    try {
      const source = await content.add(root, "plugins");
      const first = (await content.reload())[0]?.extensionBuilds?.[0];
      ok(first);
      activateLocalArtifact.mockImplementationOnce(async ({ localCapture }) => {
        key = pluginChildStartKey(localExtensionPrincipal(localCapture.capture.receipt.sourceBinding));
        await localCapture.capture.release();
        throw new ExtensionStartConsentRequiredError("no-backend", { key, identity: first.digest });
      });
      await content.decideExtension(first.id, { kind: "extension", digest: first.digest, action: "use" }, undefined, decide);
      const retry = listPendingExtensionStarts().find((start) => start.key === key)?.retry;
      if (!retry) throw new Error("Local extension did not defer");
      await writeFile(join(root, "entry.mjs"), "new source bytes");
      if (action === "retry") {
        await retry();
        const admitted = current();
        ok(admitted);
        expect(admitted.capture.receipt.artifactSha256).toBe(first.digest);
        expect(await readFile(join(admitted.capture.pluginRoot, "entry.mjs"), "utf8")).toBe("reviewed bytes");
        expect(activateLocalArtifact).toHaveBeenCalledTimes(2);
      } else {
        if (action === "Reload") await content.reload();
        if (action === "unlink") await content.detach(source.id);
        if (action === "revoke") {
          await content.decideExtension(first.id, { kind: "extension", digest: first.digest, action: "revoke" }, undefined, decide);
        }
        expect(listPendingExtensionStarts().some((start) => start.key === key)).toBe(false);
        await expect(retry()).rejects.toThrow();
        expect(activateLocalArtifact).toHaveBeenCalledOnce();
        expect(current()).toBeUndefined();
      }
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("refuses a tampered retained stage before the review prompt or activation", async () => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await writeBuild(root, "reviewed");
    const stage = vi.spyOn(PluginArtifactStore.prototype, "retainLocalCapture");
    const { content, extensions, activateLocalArtifact } = linkedExtensions(home);
    const confirm = vi.fn(async () => true);
    try {
      await content.add(root, "plugins");
      const review = (await content.reload())[0]?.extensionBuilds?.[0];
      ok(review);
      const retained = stage.mock.results[0];
      ok(retained?.type === "return");
      const capture = await retained.value as Awaited<ReturnType<PluginArtifactStore["retainLocalCapture"]>>;
      const entry = join(capture.pluginRoot, "entry.mjs");
      await chmod(entry, 0o600);
      await writeFile(entry, "tampered");
      await expect(content.decideExtension(review.id, { kind: "extension", digest: review.digest, action: "use" }, undefined, confirm)).rejects.toThrow();
      expect(confirm).not.toHaveBeenCalled();
      expect(activateLocalArtifact).not.toHaveBeenCalled();
      const repaired = (await content.reload())[0]?.extensionBuilds?.[0];
      ok(repaired);
      expect(repaired.digest).toBe(review.digest);
      expect(repaired.id).not.toBe(review.id);
      await content.decideExtension(repaired.id, { kind: "extension", digest: repaired.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledOnce();
      expect(activateLocalArtifact).toHaveBeenCalledOnce();
    } finally {
      stage.mockRestore();
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("restages the exact reviewed inventory after losing the stage and editing the source", async () => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await writeBuild(root, "reviewed entry");
    const { content, extensions, current, retireLocalArtifact } = linkedExtensions(home);
    const confirm = vi.fn(async () => true);
    try {
      await content.add(root, "plugins");
      const review = (await content.reload())[0]?.extensionBuilds?.[0];
      ok(review);
      const use = () => content.decideExtension(review.id, { kind: "extension", digest: review.digest, action: "use" }, undefined, confirm);
      await use();
      const admitted = current();
      ok(admitted);
      const original = admitted.capture;
      await retireLocalArtifact();
      await expect(original.verify()).rejects.toThrow();
      await writeFile(join(root, "entry.mjs"), "edited entry");
      await use();
      const restaged = current();
      ok(restaged);
      const replacement = restaged.capture;
      expect(replacement.generationId).not.toBe(original.generationId);
      expect(replacement.receipt.artifactSha256).toBe(review.digest);
      expect(JSON.parse(replacement.receiptRaw).files).toEqual(JSON.parse(original.receiptRaw).files);
      expect(await readFile(join(replacement.pluginRoot, "entry.mjs"), "utf8")).toBe("reviewed entry");
      expect(confirm).toHaveBeenCalledOnce();
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("seals process directory arguments and re-asks for changed inputs", async () => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await mkdir(join(root, "review"), { recursive: true });
    const launch = { command: "./worker", args: [`\${PLUGIN_ROOT}/review`] };
    await writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "local-build", description: "Local build", version: "1.0.0",
      extensions: { [AVE_EXTENSION_NAMESPACE]: {
        displayName: "Local Build", process: launch, tools: [],
        skills: [{ id: "review", path: "review" }], prompts: [{ id: "check", path: "check.md" }],
      } },
    }));
    await writeFile(join(root, "worker"), "fixture executable");
    const skill = "---\nname: review\ndescription: Review builds\n---\n";
    const prompt = "---\nname: check\nkind: template\ndescription: Check the build\n---\n";
    await writeFile(join(root, "review", "SKILL.md"), `${skill}Review changes`);
    await writeFile(join(root, "check.md"), `${prompt}Check changes`);
    const { content, extensions, retireLocalArtifact, current } = linkedExtensions(home);
    const confirm = vi.fn(async () => true);
    const getReview = async () => {
      const review = (await content.reload())[0]?.extensionBuilds?.[0];
      if (!review) throw new Error("Local extension review is missing");
      return review;
    };
    try {
      await content.add(root, "plugins");
      const review = await getReview();
      await content.decideExtension(review.id, { kind: "extension", digest: review.digest, action: "use" }, undefined, confirm);
      const admitted = current();
      if (!admitted) throw new Error("Local build was not admitted");
      const generationRoot = await realpath(admitted.capture.pluginRoot);
      const { argv } = resolveBundledArgv({
        generationRoot, dataDir: home, argv: [launch.command, ...launch.args],
        baseFingerprint: review.digest, label: "process entry", policy: "process",
      });
      expect(argv).toEqual([join(generationRoot, "worker"), join(generationRoot, "review")]);
      expect(await readdir(join(generationRoot, "review"))).toEqual(["SKILL.md"]);
      expect(await readFile(join(generationRoot, "check.md"), "utf8")).toBe(`${prompt}Check changes`);

      await writeFile(join(root, "review", "SKILL.md"), `${skill}Review the new changes`);
      const changedSkill = await getReview();
      expect(changedSkill.active).toBe(false);
      expect(changedSkill.digest).not.toBe(review.digest);
      expect(retireLocalArtifact).toHaveBeenCalledOnce();
      await content.decideExtension(changedSkill.id, { kind: "extension", digest: changedSkill.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(2);

      await writeFile(join(root, "worker"), "updated fixture executable");
      const changedWorker = await getReview();
      expect(changedWorker.active).toBe(false);
      expect(changedWorker.digest).not.toBe(changedSkill.digest);
      await content.decideExtension(changedWorker.id, { kind: "extension", digest: changedWorker.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(3);
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("drains an edited extension before restaging and aborts it on detach", async () => {
    const home = join(fixture, "profile");
    const root = join(fixture, "build");
    vi.stubEnv("AVE_HOME", home);
    await writeBuild(root, "first");
    const { content, extensions, activateLocalArtifact, retireLocalArtifact, current } = linkedExtensions(home);
    const confirm = vi.fn(async () => true);
    const getReview = async () => {
      const review = (await content.reload())[0]?.extensionBuilds?.[0];
      if (!review) throw new Error("Local extension review is missing");
      return review;
    };
    try {
      const source = await content.add(root, "plugins");
      const first = await getReview();
      await content.decideExtension(first.id, { kind: "extension", digest: first.digest, action: "use" }, undefined, confirm);
      expect(activateLocalArtifact).toHaveBeenCalledOnce();
      const prior = current();
      if (!prior) throw new Error("Local build was not admitted");
      await writeFile(join(root, "entry.mjs"), "second");
      const retirementStarted = deferred<void>();
      const finishWork = deferred<void>();
      const retireCurrent = retireLocalArtifact.getMockImplementation();
      retireLocalArtifact.mockImplementationOnce(async () => {
        retirementStarted.resolve();
        await finishWork.promise;
        try {
          prior.signal.throwIfAborted();
        } finally {
          await retireCurrent?.();
        }
      });
      const reload = getReview();
      try {
        await Promise.race([retirementStarted.promise, reload]);
        expect(prior.signal.aborted).toBe(false);
        await prior.capture.verify();
      } finally {
        finishWork.resolve();
        await reload.catch(() => undefined);
      }
      const next = await reload;
      expect(next.digest).not.toBe(first.digest);
      expect(prior.signal.aborted).toBe(false);
      await expect(prior.capture.verify()).rejects.toThrow();
      await expect(content.decideExtension(first.id, { kind: "extension", digest: first.digest, action: "use" }, undefined, confirm))
        .rejects.toThrow("review changed");
      await content.decideExtension(next.id, { kind: "extension", digest: next.digest, action: "use" }, undefined, confirm);
      expect(confirm).toHaveBeenCalledTimes(2);
      const detached = current();
      await content.detach(source.id);
      expect(detached?.signal.aborted).toBe(true);
      expect(retireLocalArtifact).toHaveBeenCalledTimes(2);
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("switches back to a previously selected same-ID linked folder without reload", async () => {
    const home = join(fixture, "profile");
    const firstRoot = join(fixture, "first");
    const secondRoot = join(fixture, "second");
    vi.stubEnv("AVE_HOME", home);
    await writeBuild(firstRoot, "first");
    await writeBuild(secondRoot, "second");
    const { content, extensions, activateLocalArtifact, current } = linkedExtensions(home);
    try {
      const firstSource = await content.add(firstRoot, "plugins");
      const secondSource = await content.add(secondRoot, "plugins");
      await content.reload();
      const first = extensions.reviews(firstSource.id)[0];
      const second = extensions.reviews(secondSource.id)[0];
      if (!first || !second) throw new Error("Expected both linked folders to have a build review");
      const confirm = vi.fn(async () => true);
      const use = (review: typeof first) => content.decideExtension(
        review.id, { kind: "extension", digest: review.digest, action: "use" }, undefined, confirm,
      );

      await use(first);
      const original = current()?.capture;
      expect(original?.receipt.artifactSha256).toBe(first.digest);
      await use(second);
      expect(current()?.capture.receipt.artifactSha256).toBe(second.digest);
      await use(first);
      expect(current()?.capture.receipt.artifactSha256).toBe(first.digest);
      expect(current()?.capture).not.toBe(original);
      expect(extensions.reviews(firstSource.id)[0]?.active).toBe(true);
      expect(extensions.reviews(secondSource.id)[0]?.active).toBe(false);

      await use(first);
      expect(activateLocalArtifact).toHaveBeenCalledTimes(3);
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally {
      await extensions.withdraw();
      content.close();
      vi.unstubAllEnvs();
    }
  });

  it("publishes scoped extension skills and prompts at idle from captured bytes", async () => {
    const home = join(fixture, "profile");
    const workspace = join(fixture, "project");
    const root = join(workspace, "build");
    const skill = join(root, "review");
    const promptFile = join(root, "check.md");
    vi.stubEnv("AVE_HOME", home);
    await mkdir(skill, { recursive: true });
    await writeFile(join(root, "entry.js"), "export default {}");
    await writeFile(join(root, "plugin.json"), JSON.stringify({
      $schema: AGENT_PLUGINS_SCHEMA_URL, name: "with-text", version: "1.0.0", description: "Example",
      extensions: { [AVE_EXTENSION_NAMESPACE]: {
        displayName: "With Text", entry: "entry.js", tools: [],
        skills: [{ id: "review", path: "review" }], prompts: [{ id: "check", path: "check.md" }],
      } },
    }));
    const save = (body: string) => Promise.all([
      writeFile(join(skill, "SKILL.md"), `---\nname: review\ndescription: Review builds\n---\n${body}`),
      writeFile(join(skill, "guide.md"), body),
      writeFile(promptFile, `---\nname: check\nkind: template\ndescription: Check the build\n---\n${body}`),
    ]);
    const activity = createConversationActivityCoordinator();
    const skills = new SkillStore({ userDir: join(home, "skills") });
    const prompts = new PersonaPromptStore({ userDir: join(home, "prompts") });
    const runtime = new LocalContent({
      activity, skills, prompts, agents: new AgentProfileStore({ userDir: join(home, "agents") }),
      policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
      workspaceAllowed: (path) => path === workspace,
    });
    try {
      await save("First");
      const source = await runtime.add(root, "plugins", { workspace });
      const selector = skills.listCatalogSync(workspace)[0]?.name;
      if (!selector) throw new Error(source.warning ?? "Extension skill was not published");
      const initial = await skills.load(selector, workspace);
      if (!initial?.agentPluginOwner) throw new Error("Extension skill has no owner");
      expect(initial.body).toBe("First");
      expect(await skills.load(selector, fixture)).toBeNull();
      expect(prompts.listTemplates(fixture)).toEqual([]);
      const template = prompts.listTemplates(workspace)[0];
      if (!template) throw new Error("Extension prompt was not published");
      expect(template.body).toBe("First");
      let finish!: () => void;
      const turn = activity.trackTurn(() => new Promise<void>((resolve) => { finish = resolve; }));
      await save("Second");
      await runtime.reload(workspace);
      expect((await skills.load(selector, workspace))?.body).toBe("First");
      expect((await prompts.getLocalTemplate(template.id, workspace))?.body).toBe("First");
      finish();
      await turn;
      expect((await skills.load(selector, workspace))?.body).toBe("Second");
      expect((await prompts.getLocalTemplate(template.id, workspace))?.body).toBe("Second");
      const detach = runtime.detach(source.id);
      expect(await skills.load(selector, workspace)).toBeNull();
      expect(await prompts.getLocalTemplate(template.id, workspace)).toBeNull();
      await detach;
    } finally {
      runtime.close();
      vi.unstubAllEnvs();
    }
  });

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
    await vi.waitFor(async () => expect((await skills.load(selector, workspace))?.body).toBe("First change"), { timeout: 10_000 });
    await save("Second change");
    await vi.waitFor(async () => expect((await skills.load(selector, workspace))?.body).toBe("Second change"), { timeout: 10_000 });
    workspaceAllowed = false;
    expect(await skills.load(selector, workspace)).toBeNull();
  } finally {
    runtime.close();
    vi.unstubAllEnvs();
  }
});

it("refuses retained project prompt buttons and skill resources on project switch, policy rotation and unlink", async () => {
  const home = join(fixture, "profile");
  vi.stubEnv("AVE_HOME", home);
  const workspace = join(fixture, "project");
  const root = join(workspace, ".agents", "plugins", "review");
  const skill = join(root, "skills", "review");
  const promptsDir = join(root, "ai.agent-connector.ave", "prompts");
  await mkdir(skill, { recursive: true });
  await mkdir(promptsDir, { recursive: true });
  await mkdir(join(skill, "references"));
  await writeFile(join(root, "plugin.json"), JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "review", version: "1.0.0" }));
  await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nReview changes");
  await writeFile(join(skill, "references", "guide.md"), "Project resource");
  await writeFile(join(promptsDir, "review.md"), "---\nname: review\ndescription: Review code\nkind: template\n---\nReview {args}");
  const policy = policySource();
  const activity = createConversationActivityCoordinator();
  const skills = new SkillStore({ userDir: join(home, "skills") });
  const prompts = new PersonaPromptStore({ userDir: join(home, "prompts") });
  const runtime = new LocalContent({
    activity, skills, prompts, policy,
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    checkFiles: async () => {}, onPublished: () => {},
    workspaceAllowed: (path) => path === workspace,
  });
  try {
    const linked = await runtime.add(join(workspace, ".agents", "plugins"), "plugins", { workspace, automatic: true });
    const [prompt] = prompts.listTemplates(workspace);
    if (!prompt) throw new Error("Expected project prompt");
    const selector = skills.listCatalogSync(workspace)[0]?.name;
    if (!selector) throw new Error("Expected project skill selector");
    const loaded = await skills.load(selector, workspace);
    if (!loaded?.agentPluginOwner) throw new Error("Expected project skill");
    const owner = loaded.agentPluginOwner;
    expect((await prompts.getLocalTemplate(prompt.id, workspace))?.body).toBe("Review {args}");
    expect(await prompts.getLocalTemplate(prompt.id, fixture)).toBeNull();
    expect(skills.readAgentPluginResource(selector, owner, "references/guide.md", workspace)?.content).toBe("Project resource");
    expect(() => skills.readAgentPluginResource(selector, owner, "references/guide.md", fixture)).toThrow(/changed/u);

    policy.change(policyLoad({ allowLocalSources: false }));
    expect(await prompts.getLocalTemplate(prompt.id, workspace)).toBeNull();
    expect(await skills.load(selector, workspace)).toBeNull();
    policy.change(policyLoad());
    expect(await skills.load(selector, workspace)).not.toBeNull();

    const firstTile = new SkillOverlay(skills);
    const secondTile = new SkillOverlay(skills);
    firstTile.register("one", loaded);
    secondTile.register("two", loaded);
    const detaching = runtime.detach(linked.id);
    for (const [overlay, session] of [[firstTile, "one"], [secondTile, "two"]] as const) {
      const [held] = overlay.list(session);
      const heldOwner = held?.agentPluginOwner;
      if (!heldOwner) throw new Error("Expected retained tile overlay");
      expect(() => skills.readAgentPluginResource(selector, heldOwner, "references/guide.md", workspace)).toThrow(/changed/u);
    }
    expect(await prompts.getLocalTemplate(prompt.id, workspace)).toBeNull();
    await detaching;
  } finally {
    runtime.close();
    vi.unstubAllEnvs();
  }
});

it("retains the last valid collection capture when a read fails and removes a deleted candidate", async () => {
  const home = join(fixture, "profile");
  vi.stubEnv("AVE_HOME", home);
  const collection = join(fixture, "collection");
  const root = join(collection, "review");
  await mkdir(root, { recursive: true });
  const file = join(root, "SKILL.md");
  const save = (body: string) => writeFile(file, `---\nname: review\ndescription: Review code\n---\n${body}`);
  await save("Retained");
  const skills = new SkillStore({ userDir: join(home, "skills") });
  let interrupted = false;
  const runtime = new LocalContent({
    activity: createConversationActivityCoordinator(), skills,
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), checkFiles: async () => { if (interrupted) throw new Error("Capture interrupted"); }, onPublished: () => {},
  });
  try {
    await runtime.add(collection, "skills");
    const selector = skills.listCatalogSync()[0]?.name;
    if (!selector) throw new Error("Expected linked skill selector");
    await save("Interrupted");
    interrupted = true;
    await runtime.reload();
    expect(runtime.list()[0]?.warning).toBe("Capture interrupted");
    expect((await skills.load(selector))?.body).toBe("Retained");
    await rm(root, { recursive: true });
    await runtime.reload();
    expect(await skills.load(selector)).toBeNull();
  } finally {
    runtime.close();
    vi.unstubAllEnvs();
  }
});
it.each(["secondary idle boundary", "capture count", "project root recreation", "profile root recreation"])("local source lifecycle covers %s", async (variant) => {
  const home = join(fixture, "profile");
  vi.stubEnv("AVE_HOME", home);
  const workspace = join(fixture, "project");
  const scope = variant === "profile root recreation" ? undefined : workspace;
  const root = join(scope ?? join(fixture, "profile-authoring"), ".agents", "plugins", "review");
  const skillDir = join(root, "skills", "review");
  const save = async (body: string) => {
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(root, "plugin.json"), JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "review", version: "1.0.0" }));
    await writeFile(join(skillDir, "SKILL.md"), `---\nname: review\ndescription: Review code\n---\n${body}`);
  };
  await save("Old body");
  const skills = new SkillStore({ userDir: join(home, "skills") });
  const main = createConversationSurfaceRuntime();
  const secondary = createConversationActivityCoordinator();
  const releaseSecondary = main.publication.add(secondary);
  let captures = 0;
  const { FolderTree } = await import("../../sources/folder-tree.js");
  const original = FolderTree.prototype.readAgentPluginPackage;
  const spy = vi.spyOn(FolderTree.prototype, "readAgentPluginPackage").mockImplementation(function (this: import("../../sources/folder-tree.js").FolderTree, subdir: string) {
    captures += 1;
    return original.call(this, subdir);
  });
  const runtime = new LocalContent({
    activity: main.publication, skills, agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), onPublished: () => {}, checkFiles: async () => {},
    workspaceAllowed: (path) => path === workspace,
  });
  let finish = () => {};
  let held: Promise<void> | undefined;
  try {
    const recreated = variant.endsWith("root recreation");
    const localRoot = recreated ? join(root, "..") : root;
    await runtime.add(localRoot, "plugins", { workspace: scope, automatic: recreated });
    const selector = skills.listCatalogSync(workspace)[0]?.name;
    if (!selector) throw new Error("Expected local skill");
    if (variant === "capture count") {
      captures = 0;
      await runtime.reload(workspace);
      expect(captures).toBe(1);
    } else if (variant === "secondary idle boundary") {
      held = secondary.trackTurn(() => new Promise<void>((resolve) => { finish = resolve; }));
      expect(secondary.isBusy()).toBe(true);
      await save("New body");
      await runtime.reload(workspace);
      expect((await skills.load(selector, workspace))?.body).toBe("Old body");
      finish();
      await held;
      expect((await skills.load(selector, workspace))?.body).toBe("New body");
    } else {
      const moved = process.platform === "win32" ? root : localRoot;
      await rename(moved, `${localRoot}-old`);
      expect(await skills.load(selector, workspace)).toBeNull();
      await save("New body");
      await runtime.reload(workspace);
      expect((await skills.load(selector, workspace))?.body).toBe("New body");
    }
  } finally {
    finish();
    await held;
    runtime.close();
    releaseSecondary();
    spy.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("discovers the first skill root created after workspace admission", async () => {
  const home = join(fixture, "profile");
  vi.stubEnv("AVE_HOME", home);
  const workspace = join(fixture, "project");
  const discovery = join(workspace, ".agents");
  const root = join(discovery, "skills");
  await mkdir(discovery, { recursive: true });
  const skills = new SkillStore({ userDir: join(home, "skills") });
  const activity = createConversationActivityCoordinator();
  const runtime = new LocalContent({
    activity, skills,
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), checkFiles: async () => {}, onPublished: () => {},
    workspaceAllowed: (path) => path === workspace,
  });
  try {
    const source = await runtime.add(root, "skills", { workspace, automatic: true });
    expect(source.candidates).toEqual([]);
    expect(watched.has(discovery)).toBe(process.platform !== "win32");
    const skill = join(root, "review");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nFirst save");
    if (process.platform === "win32") await activity.trackTurn(async () => {});
    await vi.waitFor(() => expect(runtime.list(workspace)[0]?.candidates).toEqual(["review"]), { timeout: 2500 });
    await vi.waitFor(() => expect(watched.has(discovery)).toBe(false));
    expect(watched.has(root)).toBe(true);
  } finally {
    runtime.close();
    vi.unstubAllEnvs();
  }
});

it("reopens a failed watcher at idle and bounds repeated failures", async () => {
  const platform = process.platform;
  const home = join(fixture, "profile");
  const root = join(fixture, "review");
  await mkdir(root);
  await writeFile(join(root, "SKILL.md"), "---\nname: review\ndescription: Review code\n---\nSkill body");
  vi.stubEnv("AVE_HOME", home);
  controlledWatchPath = root;
  const skills = new SkillStore({ userDir: join(home, "skills") });
  const activity = createConversationActivityCoordinator();
  let publication = deferred<void>();
  // Exercise the non-recursive watch path while keeping native folder admission.
  if (platform === "darwin") setProcessPlatform("linux");
  const runtime = new LocalContent({
    activity, skills,
    agents: new AgentProfileStore({ userDir: join(home, "agents") }),
    prompts: new PersonaPromptStore({ userDir: join(home, "prompts") }),
    policy: policySource(), checkFiles: async () => {}, onPublished: () => publication.resolve(),
  });
  setProcessPlatform(platform);
  const finishTurn = deferred<void>();
  const resumeCapture = deferred<void>();
  const captureStarted = deferred<void>();
  const readSkill = FolderTree.prototype.readStandaloneSkillFiles;
  const capture = vi.spyOn(FolderTree.prototype, "readStandaloneSkillFiles");
  let turn: Promise<void> | undefined;
  try {
    await runtime.add(root, "skills");
    publication = deferred<void>();
    const first = watched.get(root);
    if (!first) throw new Error("Expected an open watcher");
    turn = activity.trackTurn(() => finishTurn.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    first.emit("error", new Error("Simulated watcher error"));
    await vi.runOnlyPendingTimersAsync();
    expect(watched.has(root)).toBe(false);
    finishTurn.resolve();
    await turn;
    await publication.promise;
    const replacement = watched.get(root);
    if (!replacement || replacement === first) throw new Error("Expected a replacement watcher");

    publication = deferred<void>();
    replacement.emit("change", "change", "SKILL.md");
    await vi.runOnlyPendingTimersAsync();
    await publication.promise;
    expect(runtime.list()[0]?.candidates).toEqual(["review"]);

    publication = deferred<void>();
    // The root watch has opened when capture starts. Fail it before the scan registers the file's directory.
    capture.mockImplementationOnce(async function (this: FolderTree) {
      captureStarted.resolve();
      await resumeCapture.promise;
      return readSkill.call(this);
    });
    replacement.emit("error", new Error("Simulated watcher error"));
    await vi.runOnlyPendingTimersAsync();
    await captureStarted.promise;
    const retry = watched.get(root);
    if (!retry || retry === replacement) throw new Error("Expected another replacement after a successful notification");
    retry.emit("error", new Error("Simulated watcher error"));
    resumeCapture.resolve();
    await publication.promise;
    expect(watched.has(root)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    finishTurn.resolve();
    resumeCapture.resolve();
    await turn;
    runtime.close();
    capture.mockRestore();
    vi.useRealTimers();
    controlledWatchPath = undefined;
    vi.unstubAllEnvs();
  }
});
