import { createHash } from "node:crypto";
import { cp, link, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as authority from "../../shared/ave-home-authority.js";
import { recoverLocalCaptureGenerations } from "../plugin-artifact-store.js";
import type { EntryPluginManifest, PluginManifest } from "../types.js";
import {
  materializePluginContributions,
  materializePluginGenerationRoot,
  normalizePluginContributionPath,
  PluginContributionError,
  resolvePluginContributionDeclarations,
  validatePluginContributionInventory,
} from "../plugin-contributions.js";
import { makeTestTreeWritable } from "./test-helpers.js";

vi.mock("../../shared/windows-path-facts.js", async (original) =>
  (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));

withSourceHostResources();

function manifest(overrides: Partial<EntryPluginManifest> = {}): PluginManifest {
  return {
    id: "bundle-host-test",
    name: "Bundle Host Test",
    version: "1.0.0",
    entry: "dist/index.js",
    description: "fixture",
    tools: [],
    ...overrides,
  };
}

describe("plugin contribution declarations", () => {
  it("keeps contribution-free manifests compatible", () => {
    expect(resolvePluginContributionDeclarations(manifest())).toEqual([]);
  });

  it("resolves structured owner-local identities for all contribution kinds", () => {
    const resolved = resolvePluginContributionDeclarations(manifest({
      skills: [{ id: "checkin", path: "skills/checkin" }],
      hooks: [{ id: "audit", path: "hooks/audit.json" }],
      mcpServers: [{ id: "portal", path: "mcp/portal.json" }],
    }));
    expect(resolved.map(({ ownerPluginId, ownerVersion, kind, localId, path }) => ({ ownerPluginId, ownerVersion, kind, localId, path }))).toEqual([
      { ownerPluginId: "bundle-host-test", ownerVersion: "1.0.0", kind: "skill", localId: "checkin", path: "skills/checkin" },
      { ownerPluginId: "bundle-host-test", ownerVersion: "1.0.0", kind: "hook", localId: "audit", path: "hooks/audit.json" },
      { ownerPluginId: "bundle-host-test", ownerVersion: "1.0.0", kind: "mcpServer", localId: "portal", path: "mcp/portal.json" },
    ]);
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it.each([
    "/absolute", "C:/drive", "//server/share", "../escape", "skills/../escape",
    "skills//checkin", "skills/./checkin", "skills\\checkin", "skills/%2e%2e/escape",
  ])("rejects unsafe or ambiguous path %s", (path) => {
    expect(() => normalizePluginContributionPath("bundle-host-test", "skill:x", path)).toThrow(PluginContributionError);
  });

  it("rejects duplicate ids and cross-kind path containment collisions", () => {
    expect(() => resolvePluginContributionDeclarations(manifest({
      hooks: [{ id: "same", path: "hooks/a.json" }, { id: "same", path: "hooks/b.json" }],
    }))).toThrow(/duplicate_local_id/);
    expect(() => resolvePluginContributionDeclarations(manifest({
      skills: [{ id: "skill", path: "bundle" }],
      hooks: [{ id: "hook", path: "bundle/hook.json" }],
    }))).toThrow(/path_collision/);
  });

  it("keeps plugin, tool, event, and each contribution kind in independent namespaces", () => {
    const resolved = resolvePluginContributionDeclarations(manifest({
      id: "shared",
      tools: [{ name: "shared" }],
      emittedEvents: ["shared"],
      skills: [{ id: "shared", path: "skills/shared" }],
      hooks: [{ id: "shared", path: "hooks/shared.json" }],
      mcpServers: [{ id: "shared", path: "mcp/shared.json" }],
    }));
    expect(resolved.map(({ kind, localId }) => ({ kind, localId }))).toEqual([
      { kind: "skill", localId: "shared" },
      { kind: "hook", localId: "shared" },
      { kind: "mcpServer", localId: "shared" },
    ]);
  });
});

describe("plugin contribution inventory", () => {
  const full = manifest({
    skills: [{ id: "checkin", path: "skills/checkin" }],
    hooks: [{ id: "audit", path: "hooks/audit.json" }],
    mcpServers: [{ id: "portal", path: "mcp/portal.json" }],
  });

  it("requires the expected member kind and SKILL.md entry", () => {
    expect(validatePluginContributionInventory(full, [
      { path: "skills/checkin/SKILL.md", kind: "file" },
      { path: "skills/checkin/references/policy.md", kind: "file" },
      { path: "hooks/audit.json", kind: "file" },
      { path: "mcp/portal.json", kind: "file" },
    ])).toHaveLength(3);

    expect(() => validatePluginContributionInventory(full, [
      { path: "skills/checkin/readme.md", kind: "file" },
      { path: "hooks/audit.json", kind: "file" },
      { path: "mcp/portal.json", kind: "file" },
    ])).toThrow(/skill_entry_missing/);
  });

  it("rejects wrong member kinds and children below exact single-file contributions", () => {
    expect(() => validatePluginContributionInventory(manifest({
      skills: [{ id: "checkin", path: "skills/checkin" }],
    }), [{ path: "skills/checkin", kind: "file" }])).toThrow(/declared_directory_wrong_kind/);
    expect(() => validatePluginContributionInventory(manifest({
      hooks: [{ id: "audit", path: "hooks/audit.json" }],
    }), [{ path: "hooks/audit.json", kind: "directory" }])).toThrow(/declared_file_wrong_kind/);
    expect(() => validatePluginContributionInventory(manifest({
      hooks: [{ id: "audit", path: "hooks/audit.json" }],
    }), [
      { path: "hooks/audit.json", kind: "file" },
      { path: "hooks/audit.json/extra", kind: "file" },
    ])).toThrow(/undeclared_contribution_file/);
  });

  it.each(["symlink", "hardlink", "device", "other"] as const)("rejects %s archive members", (kind) => {
    expect(() => validatePluginContributionInventory(manifest(), [{ path: "payload", kind }])).toThrow(/unsupported_member_kind/);
  });

  it("rejects case or Unicode-normalized member collisions", () => {
    expect(() => validatePluginContributionInventory(manifest(), [
      { path: "Hooks/A.json", kind: "file" },
      { path: "hooks/a.json", kind: "file" },
    ])).toThrow(/member_collision/);
  });
});

describe("materializePluginContributions", () => {
  const roots: string[] = [];
  afterEach(async () => Promise.all(roots.splice(0).map(async (root) => {
    await makeTestTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  })));

  it("captures immutable verified bytes and fingerprints", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-contributions-"));
    roots.push(root);
    await mkdir(join(root, "skills", "checkin", "references"), { recursive: true });
    await writeFile(join(root, "skills", "checkin", "SKILL.md"), "# Checkin\n");
    await writeFile(join(root, "skills", "checkin", "references", "policy.md"), "read before write\n");
    const result = await materializePluginContributions(root, manifest({
      skills: [{ id: "checkin", path: "skills/checkin" }],
    }));
    expect(result).toHaveLength(1);
    expect(result[0].files.map((file) => file.path)).toEqual([
      "skills/checkin/SKILL.md",
      "skills/checkin/references/policy.md",
    ]);
    expect(result[0].fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(result[0].files)).toBe(true);
  });

  it("fingerprints reference assets from exact bytes rather than decoded text", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-contributions-bytes-"));
    roots.push(root);
    const skillPath = "skills/checkin/SKILL.md";
    const assetPath = "skills/checkin/assets/icon.bin";
    const skillBytes = Buffer.from("# Checkin\n", "utf8");
    const assetBytes = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
    await mkdir(join(root, "skills", "checkin", "assets"), { recursive: true });
    await writeFile(join(root, skillPath), skillBytes);
    await writeFile(join(root, assetPath), assetBytes);

    const [contribution] = await materializePluginContributions(root, manifest({
      skills: [{ id: "checkin", path: "skills/checkin" }],
    }));
    const expectedFiles = [
      { path: skillPath, sha256: createHash("sha256").update(skillBytes).digest("hex") },
      { path: assetPath, sha256: createHash("sha256").update(assetBytes).digest("hex") },
    ];
    const expectedFingerprint = createHash("sha256")
      .update(expectedFiles.map((file) => `${file.path}\0${file.sha256}`).join("\n"))
      .digest("hex");

    expect(contribution.files.map(({ path, sha256 }) => ({ path, sha256 }))).toEqual(expectedFiles);
    expect(contribution.fingerprint).toBe(expectedFingerprint);
  });

  it.skipIf(process.platform === "win32")("rejects installed symlinks before reading contribution bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-contributions-link-"));
    roots.push(root);
    await mkdir(join(root, "skills", "checkin"), { recursive: true });
    await symlink("/tmp", join(root, "skills", "checkin", "escape"), "dir");
    await writeFile(join(root, "skills", "checkin", "SKILL.md"), "# Checkin\n");
    await expect(materializePluginContributions(root, manifest({
      skills: [{ id: "checkin", path: "skills/checkin" }],
    }))).rejects.toThrow(/unsupported_member_kind/);
  });

  it.skipIf(process.platform === "win32")("rejects a hard-linked source before retained-generation copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-contributions-hardlink-"));
    const cacheRoot = await mkdtemp(join(tmpdir(), "ave-contributions-cache-"));
    roots.push(root, cacheRoot);
    await writeFile(join(root, "plugin.json"), "{}");
    await link(join(root, "plugin.json"), join(root, "linked.json"));
    const sha256 = createHash("sha256").update("{}").digest("hex");
    const receiptRaw = JSON.stringify({
      schemaVersion: 2,
      pluginId: "bundle-host-test",
      version: "1.0.0",
      installSource: "local-dev",
      artifactSha256: null,
      signerKeyId: null,
      installedAt: new Date(0).toISOString(),
      files: [
        { path: "plugin.json", sha256 },
        { path: "linked.json", sha256 },
      ],
    });

    await expect(materializePluginGenerationRoot(
      root,
      cacheRoot,
      "bundle-host-test",
      "a".repeat(64),
      receiptRaw,
    )).rejects.toThrow(/not a regular unlinked file/);
  });

  it.skipIf(process.platform === "win32")("seals verified generations and still removes them safely", async () => {
    const root = await mkdtemp(join(tmpdir(), "ave-contributions-seal-"));
    const cacheRoot = await mkdtemp(join(tmpdir(), "ave-contributions-cache-"));
    roots.push(root, cacheRoot);
    const body = "sealed bytes";
    await writeFile(join(root, "plugin.json"), body);
    const receiptRaw = JSON.stringify({
      schemaVersion: 2,
      pluginId: "bundle-host-test",
      version: "1.0.0",
      installSource: "local-dev",
      artifactSha256: null,
      signerKeyId: null,
      installedAt: new Date(0).toISOString(),
      files: [{ path: "plugin.json", sha256: createHash("sha256").update(body).digest("hex") }],
    });
    const generationId = "b".repeat(64);
    const payloadRoot = await materializePluginGenerationRoot(
      root,
      cacheRoot,
      "bundle-host-test",
      generationId,
      receiptRaw,
    );

    expect((await stat(payloadRoot)).mode & 0o777).toBe(0o500);
    expect((await stat(join(payloadRoot, "plugin.json"))).mode & 0o777).toBe(0o500);
    await expect(writeFile(join(payloadRoot, "plugin.json"), "mutated")).rejects.toMatchObject({ code: "EACCES" });
    expect(await readFile(join(payloadRoot, "plugin.json"), "utf8")).toBe(body);

    const { removeRetainedPluginGeneration } = await import("../plugin-contributions.js");
    await expect(removeRetainedPluginGeneration(cacheRoot, "bundle-host-test", generationId)).resolves.toBeUndefined();
    await expect(stat(payloadRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// Retained generations are read-only runtime roots; unexpected runtime directories must prevent immediate deletion.
describe("retained generation cleanup", () => {
  it.each([
    ["host", false], ["host", true], ["win32", false], ["win32", true],
  ] as const)("preserves the materialization outcome on %s when cleanup fails (rename race: %s)", async (platform, race) => {
    const hostPlatform = process.platform;
    const root = await mkdtemp(join(tmpdir(), "ave-generation-cleanup-"));
    const cacheRoot = join(root, "cache");
    const sourceBinding = "a".repeat(64);
    const generationId = "b".repeat(64);
    const localCache = join(cacheRoot, "+local-captures+");
    const generations = join(localCache, sourceBinding, "generations");
    const finalRoot = join(generations, generationId);
    const finalPayload = join(finalRoot, "payload");
    const body = "{}";
    const receiptRaw = JSON.stringify({
      schemaVersion: 2,
      pluginId: sourceBinding,
      version: "1.0.0",
      installSource: "local-dev",
      artifactSha256: null,
      signerKeyId: null,
      installedAt: new Date(0).toISOString(),
      files: [{ path: "plugin.json", sha256: createHash("sha256").update(body).digest("hex") }],
    });
    const busy = Object.assign(new Error("Temporary payload file is busy"), { code: "EBUSY" });
    const warnings = vi.spyOn(console, "warn");
    const bindFiles = authority.bindAveHomeFiles;
    const binding = vi.spyOn(authority, "bindAveHomeFiles").mockImplementation((...args) => {
      const files = bindFiles(...args);
      return {
        ...files,
        rename: async (from, to, ...options) => {
          if (to !== finalRoot) return files.rename(from, to, ...options);
          await cp(from, to, { recursive: true });
          throw Object.assign(new Error("Concurrent generation published"), { code: "ENOTEMPTY" });
        },
        unlink: async (path) => {
          if (path.startsWith(generations) && path.includes(".tmp")) throw busy;
          await files.unlink(path);
        },
      };
    });
    try {
      if (platform === "win32") setProcessPlatform("win32");
      await writeFile(join(root, "plugin.json"), race ? body : "wrong bytes");
      const result = materializePluginGenerationRoot(root, localCache, sourceBinding, generationId, receiptRaw);
      if (race) {
        await expect(result).resolves.toBe(finalPayload);
        await expect(readFile(join(finalPayload, "plugin.json"), "utf8")).resolves.toBe(body);
      } else {
        await expect(result).rejects.toMatchObject({
          name: "AggregateError",
          message: expect.stringContaining("retained generation verification failed"),
          errors: [expect.objectContaining({ message: expect.stringContaining("receipt hash mismatch") }), busy],
        });
      }
      expect(warnings.mock.calls.filter(([message]) => String(message).includes("temporary plugin generation cleanup deferred")))
        .toEqual(race ? [[expect.any(String), { pluginId: sourceBinding, generationId, err: busy }]] : []);
      expect(await readdir(generations)).toContainEqual(expect.stringMatching(/^\..+\.tmp$/u));
      binding.mockRestore();
      await recoverLocalCaptureGenerations(cacheRoot);
      expect(await readdir(generations)).toEqual([]);
    } finally {
      binding.mockRestore();
      warnings.mockRestore();
      setProcessPlatform(hostPlatform);
      await makeTestTreeWritable(root);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("removeRetainedPluginGeneration", () => {
  it("refuses a generation that holds a runtime directory and leaves it", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "retained-generation-"));
    try {
      const generationId = "a".repeat(64);
      const generation = join(cacheRoot, "acme", "generations", generationId);
      await mkdir(join(generation, "data"), { recursive: true });
      const { removeRetainedPluginGeneration } = await import("../plugin-contributions.js");
      await expect(removeRetainedPluginGeneration(cacheRoot, "acme", generationId))
        .rejects.toThrow(/holds runtime directory data\//);
      expect((await stat(join(generation, "data"))).isDirectory()).toBe(true);
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });
});
