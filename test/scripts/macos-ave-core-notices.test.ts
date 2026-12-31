import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installMacosAveCoreNotices } from "../../scripts/lib/macos-ave-core-notices.mjs";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
}));

let root: string;
let folder: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "core-notices-"));
  vi.stubEnv("CARGO_HOME", root);
  folder = join(root, "registry", "src", "index", "example-1.0.0");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(root, "licenses"));
  writeFileSync(join(folder, "LICENSE-MIT"), "Permission text");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function graph(license: string, dir = folder) {
  vi.mocked(execFileSync).mockReturnValue(JSON.stringify({
    resolve: { root: "root" },
    packages: [
      { id: "root", name: "ave-core" },
      { id: "dep", name: "example", version: "1.0.0", license, source: "registry+index", manifest_path: join(dir, "Cargo.toml") },
    ],
  }));
}

it("includes both required notices from locked offline target metadata without overwriting a prior bundle", () => {
  graph("(MIT OR Apache-2.0) AND Unicode-3.0");
  expect(() => installMacosAveCoreNotices(root)).toThrow(/LICENSE-UNICODE/u);
  writeFileSync(join(folder, "LICENSE-UNICODE"), "Supplementary text");
  installMacosAveCoreNotices(root);
  expect(vi.mocked(execFileSync).mock.calls[0][1]).toEqual(expect.arrayContaining([
    "--locked", "--offline", "--filter-platform", "aarch64-apple-darwin",
  ]));
  const result = readFileSync(join(root, "licenses", "ave-core", "NOTICE.txt"), "utf8");
  expect(result).toContain("example 1.0.0\n\nPermission text\n\nSupplementary text");
  expect(result).not.toContain(root);
  expect(() => installMacosAveCoreNotices(root)).toThrow(/EEXIST/u);
});

it("rejects an unknown license, an unrelated source and a blank notice", () => {
  graph("unknown");
  expect(() => installMacosAveCoreNotices(root)).toThrow("Unreviewed");
  graph("MIT", root);
  expect(() => installMacosAveCoreNotices(root)).toThrow("Unexpected");
  graph("MIT");
  writeFileSync(join(folder, "LICENSE-MIT"), "  \n");
  expect(() => installMacosAveCoreNotices(root)).toThrow("Invalid");
});
