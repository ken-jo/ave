import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PluginMarketplaceService } from "../marketplace.js";
import { makeTestPluginPaths } from "./test-helpers.js";

describe("PluginMarketplaceService generation coordination boundary", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, {
      recursive: true,
      force: true,
    })));
  });

  it("fails closed before marketplace install can touch durable state", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-generation-coordination-"));
    roots.push(root);
    const pluginsRoot = join(root, "plugins");
    const service = new PluginMarketplaceService(makeTestPluginPaths({ rootDir: root, pluginsRoot }));

    await expect(service.installGitPlugin(
      { name: "acme" } as Parameters<PluginMarketplaceService["installGitPlugin"]>[0],
      { stage: () => { throw new Error("unexpected stage"); } } as unknown as Parameters<PluginMarketplaceService["installGitPlugin"]>[1],
    )).rejects.toThrow("[plugin-generation] git plugin install requires coordinated generation activation");
    expect(existsSync(pluginsRoot)).toBe(false);
  });
});
