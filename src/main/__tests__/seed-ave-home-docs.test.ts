// AVE_RESOURCE_ROOT and AVE_HOME point at fixtures; real user files and packaged resources remain untouched. Packaged launch coverage verifies resource
// shipping; these cases exercise deterministic seed and upgrade behavior.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { configureHostResources } from "../host-resources.js";

import {
  listAveHomeDocUpgradeMarkers,
  seedAveHomeDocs,
} from "../seed-ave-home-docs.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { useConfigurationOwner as registerConfigurationOwnerFixture } from "../../__tests__/support/configuration-owner.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import * as homeTrust from "../../shared/ave-home-trust.js";
import * as trustManifest from "../../shared/ave-home-configuration-access.js";

registerConfigurationOwnerFixture();

let fixtures: string;
let home: string;
const prevAveHome = process.env.AVE_HOME;
const prevResourceRoot = process.env.AVE_RESOURCE_ROOT;
// Write a packaged resource fixture under <fixtures>/resources/<rel>.
function writeRes(rel: string, content: string): void {
  const p = join(fixtures, "resources", rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

beforeEach(() => {
  fixtures = mkdtempSync(join(tmpdir(), "ave-seed-fix-"));
  home = mkdtempSync(join(tmpdir(), "ave-seed-home-"));
  process.env.AVE_HOME = home;
  process.env.AVE_RESOURCE_ROOT = fixtures;
  configureHostResources({ resourcePath: join(fixtures, "resources"), isPackaged: false });

  writeRes("AGENTS.md", "AGENTS v1\n");
  writeRes(join("agents", "executor.md"), "executor v1\n");
  writeRes(join("skills", "report-writing.md"), "report v1\n");
  writeRes(join("prompts", "summarizer.md"), "summarizer v1\n");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTmpDir(fixtures);
  await cleanupTmpDir(home);
  if (prevAveHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = prevAveHome;
  if (prevResourceRoot === undefined) delete process.env.AVE_RESOURCE_ROOT;
  else process.env.AVE_RESOURCE_ROOT = prevResourceRoot;

});

describe("seedAveHomeDocs — first boot", () => {
  it.runIf(process.platform === "win32")("refuses seed file and directory effects after drift during the trust intent", async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const fixture = bootWindowsHomeDriftFixture(fixtures);
    const before = readdirSync(fixture.home);
    const publication = trustManifest.withAveHomeTrustPublication;
    const intent = vi.spyOn(trustManifest, "withAveHomeTrustPublication").mockImplementationOnce((home, stage) =>
      publication(home, (write, resumed, owner) => stage(content => {
        write(content);
        fixture.restamp();
      }, resumed, owner)));
    try {
      expect((await seedAveHomeDocs()).seeded).toEqual([]);
      expect(intent).toHaveBeenCalled();
      expect(readdirSync(fixture.home)).toEqual(before);
    } finally {
      intent.mockRestore();
      fixture.close();
    }
  });

  it("allows host events between completed template directories", async () => {
    const events: string[] = [];
    const write = homeTrust.writeAveHomeInputFileSync;
    vi.spyOn(homeTrust, "writeAveHomeInputFileSync").mockImplementation((...args) => {
      write(...args);
      const dir = dirname(args[0]);
      events.push(dir);
      if (dir === join(home, "agents")) setImmediate(() => events.push("host"));
    });

    await seedAveHomeDocs();
    expect(events).toEqual([join(home, "agents"), "host", join(home, "skills"), join(home, "prompts")]);
  });

  it("installs instructions, agent profiles, skills, and role prompts on first boot", async () => {
    const r = await seedAveHomeDocs();

    expect(r.seeded).toContain(join("agents", "executor.md"));
    expect(r.seeded).toContain(join("skills", "report-writing.md"));
    expect(r.seeded).toContain(join("prompts", "summarizer.md"));
    expect(r.upgraded).toEqual([]);

    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain("\nAGENTS v1\n<!-- AVE:END MANAGED -->");
    expect(readFileSync(join(home, "agents", "executor.md"), "utf8")).toBe(
      "executor v1\n",
    );
    expect(readFileSync(join(home, "skills", "report-writing.md"), "utf8")).toBe(
      "report v1\n",
    );
    expect(readFileSync(join(home, "prompts", "summarizer.md"), "utf8")).toBe(
      "summarizer v1\n",
    );
  });

  it("resolves dev resources independent of process.cwd() (regression: chdir-before-seed)", async () => {
    // ensureWorkspaceCwd() chdir()s the main process to ~/.ave/workspace before boot. Seeding must still find the repo's resources/ via the module-anchored
    // walk-up, not a cwd-relative join (and not app.getAppPath(), which points at the script dir under `bun run start`).
    const originalCwd = process.cwd();
    const elsewhere = mkdtempSync(join(tmpdir(), "ave-seed-cwd-"));
    process.chdir(elsewhere);
    try {
      const r = await seedAveHomeDocs();
        expect(r.seeded).toContain(join("skills", "report-writing.md"));
      expect(readFileSync(join(home, "skills", "report-writing.md"), "utf8")).toBe(
        "report v1\n",
      );
    } finally {
      process.chdir(originalCwd);
      await cleanupTmpDir(elsewhere);
    }
  });

  it("seeds files as 0o600 (POSIX)", async () => {
    if (process.platform === "win32") return;
    await seedAveHomeDocs();
    expect(statSync(join(home, "AGENTS.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "agents", "executor.md")).mode & 0o777).toBe(
      0o600,
    );
  });

  it("is a no-op when re-run against byte-identical packaged content", async () => {
    await seedAveHomeDocs();
    const r2 = await seedAveHomeDocs();
    expect(r2.seeded).toEqual([]);
    expect(r2.upgraded).toEqual([]);
  });

  it("uses the injected resources directory in a packaged runtime", async () => {
    const resourcesPath = mkdtempSync(join(tmpdir(), "ave-packaged-resources-"));
    try {
      configureHostResources({ resourcePath: resourcesPath, isPackaged: true });
      writeFileSync(join(resourcesPath, "AGENTS.md"), "PACKAGED AGENTS\n");
      mkdirSync(join(resourcesPath, "agents"), { recursive: true });
      mkdirSync(join(resourcesPath, "skills"), { recursive: true });
      mkdirSync(join(resourcesPath, "prompts"), { recursive: true });
      writeFileSync(join(resourcesPath, "agents", "executor.md"), "packaged executor\n");
      writeFileSync(join(resourcesPath, "skills", "report-writing.md"), "packaged report\n");
      writeFileSync(join(resourcesPath, "prompts", "summarizer.md"), "packaged prompt\n");

      await seedAveHomeDocs();

      expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain("\nPACKAGED AGENTS\n<!-- AVE:END MANAGED -->");
      expect(readFileSync(join(home, "skills", "report-writing.md"), "utf8")).toBe("packaged report\n");
    } finally {
      await cleanupTmpDir(resourcesPath);
    }
  });

  it("does not open packaged profiles already present in the home", async () => {
    await seedAveHomeDocs();
    const name = "installed.md";
    writeFileSync(join(home, "agents", name), "local");
    // This packaged entry would fail if read as a file.
    mkdirSync(join(fixtures, "resources", "agents", name));
    const warn = vi.spyOn(console, "warn");
    const result = await seedAveHomeDocs();
    expect(warn.mock.calls.some(([message]) => String(message).includes(name))).toBe(false);
    expect(result.seeded).toEqual([]);
    expect(readFileSync(join(home, "agents", name), "utf8")).toBe("local");
  });

  it("keeps user-edited agent profiles seed-only without creating .new markers", async () => {
    await seedAveHomeDocs();
    writeFileSync(join(home, "agents", "executor.md"), "user executor\n");
    writeRes(join("agents", "executor.md"), "executor v2\n");

    const r = await seedAveHomeDocs();

    expect(r.upgraded).not.toContain(join("agents", "executor.md"));
    expect(readFileSync(join(home, "agents", "executor.md"), "utf8")).toBe(
      "user executor\n",
    );
    expect(existsSync(join(home, "agents", "executor.md.new"))).toBe(false);
  });

});

describe("seedAveHomeDocs — one offer per packaged version", () => {
  // Pin the clock to make dated marker names deterministic, including offers within the same millisecond.
  async function seedAt(iso: string): ReturnType<typeof seedAveHomeDocs> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
    try {
      return await seedAveHomeDocs();
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([["skills", "report-writing.md"], ["prompts", "summarizer.md"]])("offers each %s version once and keeps its offers", async (directory, filename) => {
    const skill = join(directory, filename);
    const skillDir = join(home, directory);
    await seedAveHomeDocs();
    writeFileSync(join(home, skill), "user report\n");
    writeRes(skill, "report v2\n");
    expect((await seedAt("2026-01-01T00:00:00.000Z")).upgraded).toContain(skill);
    expect(readFileSync(join(home, `${skill}.new`), "utf8")).toBe("report v2\n");

    writeRes(skill, "report v3\n");
    expect((await seedAt("2026-01-02T00:00:00.000Z")).upgraded).toContain(skill);
    const afterV3 = readdirSync(skillDir).sort();
    expect(afterV3.filter((f) => f.startsWith(`${filename}.new`))).toHaveLength(2);

    expect((await seedAt("2026-01-03T00:00:00.000Z")).upgraded).not.toContain(skill);
    expect(readdirSync(skillDir).sort()).toEqual(afterV3);
    expect(listAveHomeDocUpgradeMarkers(home).map(({ sourcePath }) => sourcePath)).toEqual([skill, skill]);
    expect(readFileSync(join(home, skill), "utf8")).toBe("user report\n");
  });
});
