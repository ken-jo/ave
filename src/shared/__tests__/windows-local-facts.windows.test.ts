import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
import { useTempPaths } from "../../__tests__/test-helpers.js";
import {
  _releaseWindowsHelperPinsForTest, windowsPathKindHelperIn, withWindowsFactsLibrary, withWindowsPathKindHelper,
} from "../../main/windows-paths/path-kind-launcher.js";
import { readLocalWindowsFacts } from "../windows-paths/local-facts.js";
import { WindowsHelperReplyOverflowError } from "../windows-paths/path-kind-errors.js";

const resources = resolve("resources");
const helper = windowsPathKindHelperIn(resources);
const library = join(resources, "windows-path-kind", process.arch, "ave_path_facts.dll");
const limit = 1024 * 1024;

describe.skipIf(process.platform !== "win32")("verified local Windows path observations", () => {
  const scratch = useTempPaths("ave-local-facts-", "파일 with spaces.txt");

  beforeEach(() => {
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(readFileSync(helper)));
    vi.stubGlobal("__AVE_WINDOWS_PATH_FACTS_SHA256__", windowsPeImageDigest(readFileSync(library)));
  });

  afterEach(() => {
    _releaseWindowsHelperPinsForTest();
    vi.unstubAllGlobals();
  });

  it.each([undefined, null, "0".repeat(64)])("refuses a missing or incorrect library digest (%s) before loading", digest => {
    vi.stubGlobal("__AVE_WINDOWS_PATH_FACTS_SHA256__", digest);
    const load = vi.fn();
    expect(() => withWindowsPathKindHelper(image => withWindowsFactsLibrary(image, load), resources))
      .toThrow(digest ? "does not match this build" : "Missing Windows path library digest");
    expect(load).not.toHaveBeenCalled();
  });

  it.each([["--pin"], ["--dacl"], ["--dacl", "--access-no-account"], ["--dacl", "--access"]])(
    "agrees with the executable for %s %s on existing and missing files",
    (...flags) => {
      const path = scratch();
      writeFileSync(path, "fixture");
      const args = [...flags, path, `${path}.missing`];
      withWindowsPathKindHelper(image => {
        const local = readLocalWindowsFacts(image, args, limit);
        const cli = execFileSync(image, args, { windowsHide: true, encoding: "utf8" });
        // Other tests can change a shared temporary ancestor between the two calls.
        const rows = (text: string) => JSON.parse(text, (key, value) => key === "changeTime" ? undefined : value);
        expect(rows(Buffer.from(local).toString("utf8"))).toEqual(rows(cli));
      }, resources);
    },
  );

  it("observes a replaced file and cannot overwrite the earlier reply", () => {
    const path = scratch();
    writeFileSync(path, "first");
    const args = ["--pin", path];
    const read = () => withWindowsPathKindHelper(image => readLocalWindowsFacts(image, args, limit), resources);
    const before = read();
    const saved = Buffer.from(before);
    renameSync(path, `${path}.old`);
    writeFileSync(path, "second");
    const after = read();
    const identity = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString("utf8"))[0].fileId;
    expect(identity(after)).not.toEqual(identity(saved));
    expect(before).toEqual(saved);
  });

  it.each(["--hold", "--commit-home-config-v1", "--protect-home-v1", "--dir-delete", "--deny-acls", "--dacl --content"])(
    "refuses %s at the native read-only boundary", mode => {
      const path = scratch();
      writeFileSync(path, "unchanged");
      expect(() => readLocalWindowsFacts(helper, [...mode.split(" "), path], limit)).toThrow(expect.objectContaining({ status: 2 }));
      expect(readFileSync(path, "utf8")).toBe("unchanged");
    },
  );

  it("rejects empty, truncated and oversized native frames without touching the reply", () => {
    const ffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
    const observe = withWindowsFactsLibrary(helper, path =>
      ffi.load(path).func("int32_t ave_observe_paths(const void *, uint32_t, void *, uint32_t)"));
    const output = Buffer.alloc(64, 0x55);
    for (const bytes of [Buffer.alloc(0), Buffer.from([1]), Buffer.alloc(65536)]) {
      expect(observe(bytes, bytes.length, output, output.length)).toBe(-2);
      expect(output).toEqual(Buffer.alloc(64, 0x55));
    }
  });

  it("rejects malformed and oversized requests, bounds the reply and recovers", () => {
    const path = scratch();
    const args = ["--pin", path];
    for (const invalid of ["", "first\0second", "x".repeat(32768)]) {
      expect(() => readLocalWindowsFacts(helper, ["--pin", invalid], limit)).toThrow("Invalid Windows identity request");
    }
    for (const capacity of [0, -1, 1.5, Number.NaN, 8 * limit + 1]) {
      expect(() => readLocalWindowsFacts(helper, args, capacity)).toThrow("Invalid Windows identity request");
    }
    expect(() => readLocalWindowsFacts(helper, args, 1)).toThrow(WindowsHelperReplyOverflowError);
    expect(JSON.parse(Buffer.from(readLocalWindowsFacts(helper, args, limit)).toString("utf8"))).toMatchObject([{ exists: false }]);
  });
});
