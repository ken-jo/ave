import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
/** Use a synthetic home: a failed sweep guard must never delete a running app’s data. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const fake = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => fake.home }, homedir: () => fake.home };
});

import { tmpdir } from "node:os";
import { sweepSandboxPrivateRoot, sweepSandboxPrivateRoots } from "../steps/sandbox-init.js";
import * as entries from "../../plugins/installed-entry-fs.js";
import { makeTestTreeWritable } from "../../plugins/__tests__/test-helpers.js";

let ave: string;
let planted: string[];
let scratch: string[];

function plant(path: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "kept");
  return path;
}

beforeEach(() => {
  fake.home = mkdtempSync(join(tmpdir(), "ave-sweep-guard-"));
  scratch = [fake.home];
  ave = join(fake.home, ".ave");
  planted = [
    plant(join(ave, "sandbox", "home", "ave-sandbox-home-live", "kept")),
    plant(join(ave, "sandbox", "tmp", "plugin-61", "kept")),
    plant(join(ave, "plugins", "kept")),
  ];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of scratch) {
    await makeTestTreeWritable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function expectNothingRemoved(): void {
  for (const path of planted) expect(existsSync(path), `${path} was removed`).toBe(true);
}

describe("the sandbox sweep in a test process", () => {
  it("refuses a root under the real ~/.ave and touches nothing there", async () => {
    await expect(sweepSandboxPrivateRoot(join(ave, "sandbox", "home"), new Set())).rejects.toThrow(
      /refusing to sweep .* from a test process/,
    );
    await expect(sweepSandboxPrivateRoot(ave, new Set())).rejects.toThrow(/refusing to sweep/);
    expectNothingRemoved();
  });

  it.runIf(process.platform !== "linux")("refuses it in another letter case, the same directory there", async () => {
    await expect(sweepSandboxPrivateRoot(join(fake.home, ".AVE", "sandbox", "home"), new Set())).rejects.toThrow(
      /refusing to sweep/,
    );
    expectNothingRemoved();
  });

  it.skipIf(!canCreateSymlinks())("refuses a root named by its real path when HOME is reached through a link", async () => {
    // Resolve home symlinks before comparison, including macOS /tmp aliases.
    const links = mkdtempSync(join(tmpdir(), "ave-sweep-guard-link-"));
    scratch.push(links);
    const realHome = realpathSync(fake.home);
    const linkedHome = join(links, "home");
    symlinkSync(realHome, linkedHome);
    fake.home = linkedHome;
    await expect(sweepSandboxPrivateRoot(join(realHome, ".ave", "sandbox", "tmp"), new Set())).rejects.toThrow(
      /refusing to sweep/,
    );
    await expect(sweepSandboxPrivateRoot(join(realHome, ".ave"), new Set())).rejects.toThrow(/refusing to sweep/);
    expectNothingRemoved();
  });

  it("fails the paired boot sweep instead of logging, with neither root touched", async () => {
    vi.stubEnv("AVE_HOME", ave);
    await expect(sweepSandboxPrivateRoots()).rejects.toThrow(/refusing to sweep/);
    expectNothingRemoved();
  });

  it("starts both sibling sweeps and waits for the other root when one fails", async () => {
    const home = join(ave, "test-tmp", "paired");
    vi.stubEnv("AVE_HOME", home);
    const tmpEntry = plant(join(home, "sandbox", "tmp", "busy"));
    const homeEntry = plant(join(home, "sandbox", "home", "stale"));
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const remove = vi.spyOn(entries, "removeOwnedPluginTree").mockImplementation(async path => {
      if (path === homeEntry) throw new Error("locked");
      await pending;
    });
    let settled = false;
    const sweep = sweepSandboxPrivateRoots().then(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
      expect(remove).toHaveBeenCalledWith(tmpEntry, "ordinary");
      expect(remove).toHaveBeenCalledWith(homeEntry, "ordinary");
      expect(settled).toBe(false);
    } finally {
      release();
      await sweep;
      remove.mockRestore();
    }
    expectNothingRemoved();
  });

  it("sweeps a root under ~/.ave/test-tmp, which is the tests' own, keeping and counting entries in use", async () => {
    const root = join(ave, "test-tmp", "sbx-case", "home");
    mkdirSync(join(root, "stale"), { recursive: true });
    // Confined processes can leave owner-inaccessible directories and user-immutable files.
    const closed = join(root, "closed");
    mkdirSync(join(closed, "inner"), { recursive: true });
    writeFileSync(join(closed, "inner", "file"), "x");
    chmodSync(join(closed, "inner"), 0o000);
    chmodSync(closed, 0o000);
    if (process.platform === "darwin") {
      const flagged = join(root, "flagged");
      mkdirSync(flagged);
      writeFileSync(join(flagged, "file"), "x");
      execFileSync("/usr/bin/chflags", ["uchg", join(flagged, "file")]);
      execFileSync("/usr/bin/chflags", ["uchg", flagged]);
    }
    const live = join(root, "live");
    mkdirSync(live);
    await expect(sweepSandboxPrivateRoot(root, new Set([live]))).resolves.toEqual({
      removed: process.platform === "darwin" ? 3 : 2,
      kept: 1,
    });
    expect(readdirSync(root)).toEqual(["live"]);
    expectNothingRemoved();
  });
});
