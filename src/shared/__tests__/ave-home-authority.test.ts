import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { bindAveHomeFiles, replaceAveHomeAuthorityFileIf, retryAveHomeRename, writeAveHomeAuthorityFile } from "../ave-home-authority.js";
import * as windowsPathFacts from "../windows-path-facts.js";
import { carryPluginStateDirs } from "../../plugins/plugin-storage-layout.js";

vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));
vi.mock("node:fs/promises", async original => ({ ...await original<typeof fsPromises>() }));

registerConfigurationOwner();

it.runIf(process.platform === "win32")("bounds each staging write submission for oversized buffers", async () => {
  const parent = mkdtempSync(join(tmpdir(), "authority-write-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  const path = join(fixture.home, "download");
  const block = Buffer.alloc(2 * 1024 * 1024 + 7, 3);
  const open = fsPromises.open;
  const lengths: number[] = [];
  const observed = vi.spyOn(fsPromises, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const write = handle.write.bind(handle);
    return Object.assign(handle, {
      write: async (bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset) => {
        lengths.push(length);
        return write(bytes, offset, length);
      },
    });
  });
  try {
    const file = await bindAveHomeFiles(path).createExclusive(path, 0o600);
    try {
      await file.write(block);
    } finally {
      await file.close();
    }
    expect(lengths).toEqual([1024 * 1024, 1024 * 1024, 7]);
    expect(readFileSync(path).equals(block)).toBe(true);
  } finally {
    observed.mockRestore();
    fixture.close();
    await cleanupTmpDir(parent);
  }
});

it.runIf(process.platform === "win32").each(["unchanged", "widened"] as const)(
  "rechecks %s home permissions after a short staging write", async (permissions) => {
    const parent = mkdtempSync(join(tmpdir(), "authority-write-"));
    const fixture = bootWindowsHomeDriftFixture(parent);
    const path = join(fixture.home, "download");
    const block = Buffer.alloc(1024 * 1024, 1);
    const half = block.length / 2;
    block.fill(2, half);
    const open = fsPromises.open;
    const submit = vi.fn();
    const observed = vi.spyOn(fsPromises, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const write = handle.write.bind(handle);
      submit.mockImplementation(async (bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset) => {
        const result = await write(bytes, offset, Math.min(half, length));
        if (permissions === "widened") fixture.restamp();
        return result;
      });
      return Object.assign(handle, { write: submit });
    });
    try {
      const file = await bindAveHomeFiles(path).createExclusive(path, 0o600);
      try {
        if (permissions === "widened") {
          await expect(file.write(block)).rejects.toMatchObject({ reason: "permissions", path });
          expect(submit).toHaveBeenCalledTimes(1);
          expect(readFileSync(path).equals(block.subarray(0, half))).toBe(true);
        } else {
          await file.write(block);
          expect(submit).toHaveBeenCalledTimes(2);
          expect(readFileSync(path).equals(block)).toBe(true);
        }
      } finally {
        await file.close();
      }
    } finally {
      observed.mockRestore();
      fixture.close();
      await cleanupTmpDir(parent);
    }
  },
);

it.runIf(process.platform === "win32")("refuses publication when the root DACL widens with unchanged observed ChangeTime", async () => {
  const parent = mkdtempSync(join(tmpdir(), "authority-write-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  const path = join(fixture.home, "config", "authority-write.json");
  const fstat = fs.fstatSync;
  const observed = vi.spyOn(fs, "fstatSync");
  try {
    writeAveHomeAuthorityFile(path, "one");
    const root = fs.statSync(fixture.home, { bigint: true });
    observed.mockImplementation(((...args: Parameters<typeof fstat>) => {
      const stat = Reflect.apply(fstat, undefined, args);
      if ("ctimeNs" in stat && stat.dev === root.dev && stat.ino === root.ino) {
        Object.assign(stat, { ctimeNs: root.ctimeNs });
      }
      return stat;
    }) as typeof fstat);
    expect(() => replaceAveHomeAuthorityFileIf(path, "two", () => {
      fixture.restamp();
      return true;
    })).toThrow(expect.objectContaining({ reason: "permissions" }));
    expect(readFileSync(path, "utf8")).toBe("one");
  } finally {
    observed.mockRestore();
    fixture.close();
    await cleanupTmpDir(parent);
  }
});

it.runIf(process.platform === "win32")("keeps plugin state in the source when its own root evidence is refused", async () => {
  const parent = mkdtempSync(join(tmpdir(), "carry-roots-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  try {
    const source = join(fixture.home, "source");
    const destinationHome = join(parent, "destination-home");
    const destination = join(destinationHome, "destination");
    mkdirSync(join(source, "data"), { recursive: true });
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(source, "data", "state.txt"), "predecessor");
    fixture.restamp();
    vi.stubEnv("AVE_HOME", destinationHome);

    await expect(carryPluginStateDirs(source, destination, { onConflict: "reject" }, {
      sourceHome: fixture.home, destinationHome,
    })).rejects.toMatchObject({ reason: "permissions", path: join(source, "data") });
    expect(existsSync(join(source, "data", "state.txt"))).toBe(true);
    expect(existsSync(join(destination, "data"))).toBe(false);
  } finally {
    fixture.close();
    await cleanupTmpDir(parent);
  }
});

it.runIf(process.platform === "win32").each(["source", "destination", "neither"] as const)(
  "keeps both conflicting state directories on source refusal when %s is empty",
  async (empty) => {
    const parent = mkdtempSync(join(tmpdir(), "carry-conflict-"));
    const fixture = bootWindowsHomeDriftFixture(parent);
    try {
      const source = join(fixture.home, "source");
      const destinationHome = join(parent, "destination-home");
      const destination = join(destinationHome, "destination");
      for (const [label, root] of [["source", source], ["destination", destination]]) {
        mkdirSync(join(root, "data"), { recursive: true });
        if (label !== empty) writeFileSync(join(root, "data", "state.txt"), label);
      }
      fixture.restamp();
      vi.stubEnv("AVE_HOME", destinationHome);
      const moveAside = vi.fn(async () => {});

      await expect(carryPluginStateDirs(source, destination, {
        onConflict: "resolve", unattributedRoot: destination, moveAside,
      }, { sourceHome: fixture.home, destinationHome })).rejects.toMatchObject({ reason: "permissions" });
      expect(moveAside).not.toHaveBeenCalled();
      expect(existsSync(join(source, "data"))).toBe(true);
      expect(existsSync(join(destination, "data"))).toBe(true);
      expect(existsSync(join(source, "data", "state.txt"))).toBe(empty !== "source");
      expect(existsSync(join(destination, "data", "state.txt"))).toBe(empty !== "destination");
    } finally {
      fixture.close();
      await cleanupTmpDir(parent);
    }
  },
);

it.runIf(process.platform === "win32")("probes a shared root once per move attempt and refuses a restamped retry", async () => {
  const parent = mkdtempSync(join(tmpdir(), "retry-root-"));
  const fixture = bootWindowsHomeDriftFixture(parent);
  const readDacls = vi.spyOn(windowsPathFacts, "readWindowsDacls");
  try {
    const from = join(fixture.home, "source");
    const to = join(fixture.home, "destination");
    const move = vi.fn(async () => {
      fixture.restamp();
      throw Object.assign(new Error("fixture lock"), { code: "EBUSY" });
    });
    await expect(retryAveHomeRename(from, to, move, { sleep: async () => {} }, {
      sourceHome: fixture.home, destinationHome: fixture.home.toUpperCase(),
    })).rejects.toMatchObject({ reason: "permissions" });
    expect(move).toHaveBeenCalledTimes(1);
    expect(readDacls.mock.calls.filter(([, options]) => options?.access === "sid-only")).toHaveLength(2);
  } finally {
    readDacls.mockRestore();
    fixture.close();
    await cleanupTmpDir(parent);
  }
});
