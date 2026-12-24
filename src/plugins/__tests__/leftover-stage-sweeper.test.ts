import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discardMarketplaceScratch } from "../../marketplace/content/removal.js";
import { TOMBSTONE_SUBDIR } from "../installed-entry-layout.js";
import { PluginArtifactStore } from "../plugin-artifact-store.js";
import { sweepLeftoverStageDirs } from "../leftover-stage-sweeper.js";
import { cleanupTmpDir, makeStore, makeTmpDir } from "./artifact-store-test-helpers.js";
import { agentPluginsDocument } from "./test-helpers.js";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...original,
    createLogger: (name: string) =>
      name === "plugins/leftover-stage-sweeper" ? { warn } : original.createLogger(name),
  };
});
vi.mock("../../marketplace/content/removal.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../marketplace/content/removal.js")>();
  return { ...original, discardMarketplaceScratch: vi.fn(original.discardMarketplaceScratch) };
});

const UUID = "0b7e4c1a-3f52-4d86-9a1b-2c3d4e5f6071";
const owner = () => true;

describe("sweepLeftoverStageDirs", () => {
  let tmp: string;
  let pluginsRoot: string;

  beforeEach(() => {
    warn.mockClear();
    tmp = makeTmpDir("leftover-stage-");
    pluginsRoot = resolve(tmp, "installed");
    mkdirSync(pluginsRoot);
  });
  afterEach(() => cleanupTmpDir(tmp));

  function acmeZip(): Buffer {
    const zip = new AdmZip();
    zip.addFile("plugin.json", Buffer.from(JSON.stringify(agentPluginsDocument({ id: "acme", version: "2" }))));
    zip.addFile("dist/index.js", Buffer.from("export {};"));
    return zip.toBuffer();
  }

  /** Unpack an update that waits before its commit until `finish` is called. */
  async function waitingUpdate(
    store = makeStore(tmp),
    id = "acme",
    zip = acmeZip(),
  ): Promise<{ stage: string; finish: () => Promise<unknown> }> {
    let release = (): void => undefined;
    const released = new Promise<void>((done) => { release = done; });
    let installed: Promise<unknown> = Promise.resolve();
    const stage = await new Promise<string>((staged, failed) => {
      installed = store.extractZipWithCommit(id, zip, async () => undefined, {
        coordinateCommit: async ({ pluginRoot, durableCommit }) => {
          staged(pluginRoot);
          await released;
          return { result: await durableCommit() };
        },
      });
      installed.catch(failed);
    });
    return { stage, finish: () => { release(); return installed; } };
  }

  function seedDir(name: string, file = "plugin.json"): string {
    const dir = join(pluginsRoot, name);
    mkdirSync(resolve(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), "x");
    return dir;
  }

  it("removes the stage an update left when the app quit while it waited", async () => {
    const { stage } = await waitingUpdate();
    expect(readdirSync(pluginsRoot)).toEqual([basename(stage)]);

    await (await sweepLeftoverStageDirs(pluginsRoot, owner))();

    expect(readdirSync(pluginsRoot)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("removes the stage of an MCP server package and keeps the installed servers", async () => {
    const mcpRoot = join(tmp, "mcp");
    mkdirSync(join(mcpRoot, "files", "server"), { recursive: true });
    writeFileSync(join(mcpRoot, "servers.json"), "{}");
    const zip = new AdmZip();
    zip.addFile("server/index.js", Buffer.from("export {};"));
    const store = new PluginArtifactStore({ installRoot: mcpRoot, cacheRoot: join(mcpRoot, ".cache") });
    const { stage } = await waitingUpdate(store, "files", zip.toBuffer());
    expect(readdirSync(mcpRoot)).toContain(basename(stage));

    await (await sweepLeftoverStageDirs(mcpRoot, owner))();

    expect(readdirSync(mcpRoot).sort()).toEqual(["files", "servers.json"]);
    expect(existsSync(join(mcpRoot, "files", "server"))).toBe(true);
  });

  it("keeps everything that is not a stage directly in the plugins folder", async () => {
    const kept = [
      "acme",
      `.acme.old-${UUID}`,
      ".acme.stage-1",
      `.acme.stage-${UUID}.bak`,
      `acme.stage-${UUID}`,
      `.-acme.stage-${UUID}`,
    ];
    for (const name of kept) seedDir(name);
    const nested = seedDir(join("acme", `.other.stage-${UUID}`));
    const file = `.file.stage-${UUID}`;
    writeFileSync(join(pluginsRoot, file), "x");
    seedDir(`.acme.stage-${UUID}`);

    await (await sweepLeftoverStageDirs(pluginsRoot, owner))();

    expect(readdirSync(pluginsRoot).sort()).toEqual([...kept, file].sort());
    expect(existsSync(join(nested, "plugin.json"))).toBe(true);
  });

  it("removes a link with a stage name as a link, leaving its target", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(join(outside, "data"), { recursive: true });
    writeFileSync(join(outside, "data", "keep"), "keep");
    symlinkSync(outside, join(pluginsRoot, `.acme.stage-${UUID}`), "junction");

    await (await sweepLeftoverStageDirs(pluginsRoot, owner))();

    expect(readdirSync(pluginsRoot)).toEqual([]);
    expect(readFileSync(join(outside, "data", "keep"), "utf8")).toBe("keep");
  });

  it("hands a stage that holds a runtime directory to the tombstone sweep", async () => {
    seedDir(`.acme.stage-${UUID}`, join("data", "state"));

    await (await sweepLeftoverStageDirs(pluginsRoot, owner))();

    expect(readdirSync(pluginsRoot)).toEqual([TOMBSTONE_SUBDIR]);
    const tombstones = join(pluginsRoot, TOMBSTONE_SUBDIR);
    expect(readdirSync(tombstones).map((name) => existsSync(join(tombstones, name, "data", "state")))).toEqual([true]);
  });

  it("leaves the running update of the process that holds the home alone", async () => {
    const { stage, finish } = await waitingUpdate();

    await (await sweepLeftoverStageDirs(pluginsRoot, () => false))();

    expect(existsSync(stage)).toBe(true);
    await finish();
    expect(readdirSync(pluginsRoot)).toEqual(["acme"]);
  });

  it("leaves an update alone that starts while leftovers are still being removed", async () => {
    const leftover = seedDir(`.acme.stage-${UUID}`);
    let remove = (): void => undefined;
    const held = new Promise<void>((done) => { remove = done; });
    const original = vi.mocked(discardMarketplaceScratch).getMockImplementation();
    vi.mocked(discardMarketplaceScratch).mockImplementationOnce(async (path) => { await held; await original?.(path); });

    const removal = (await sweepLeftoverStageDirs(pluginsRoot, owner))();
    const { finish } = await waitingUpdate();
    remove();
    await removal;

    expect(existsSync(leftover)).toBe(false);
    await finish();
    expect(readdirSync(pluginsRoot)).toEqual(["acme"]);
  });

  it("logs one line for a stage it cannot remove, removes the others and lets the start go on", async () => {
    const stuck = `.acme.stage-${UUID}`;
    seedDir(stuck);
    seedDir(`.beta.stage-${UUID}`);
    const remove = vi.mocked(discardMarketplaceScratch);
    const original = remove.getMockImplementation();
    remove.mockImplementation(async (path) => {
      if (basename(path) === stuck) throw Object.assign(new Error("in use"), { code: "EBUSY" });
      await original?.(path);
    });

    try {
      await (await sweepLeftoverStageDirs(pluginsRoot, owner))();
    } finally {
      if (original) remove.mockImplementation(original);
    }

    expect(readdirSync(pluginsRoot)).toEqual([stuck]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ name: stuck }), expect.any(String));
  });
});
