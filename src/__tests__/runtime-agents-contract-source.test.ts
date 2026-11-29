import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const runtimeContract = readFileSync(
  resolve(repoRoot, "resources/AGENTS.md"),
  "utf8",
);
const seedSource = readFileSync(
  resolve(repoRoot, "src/main/seed-ave-home-docs.ts"),
  "utf8",
);

const authoritySource = readFileSync(
  resolve(repoRoot, "src/shared/ave-home-authority.ts"),
  "utf8",
);

describe("packaged runtime AGENTS.md contract", () => {
  it("stays within the lean prompt budget", () => {
    expect(Buffer.byteLength(runtimeContract, "utf8")).toBeLessThanOrEqual(8_000);
  });

  it("carries no language of its own for the model to answer in", () => {
    // Keep the prompt contract in the default locale; the request determines response language.
    const cjk = runtimeContract.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/gu);
    expect(cjk ?? []).toEqual([]);
  });

  it("tells the reply to follow the request rather than the contract", () => {
    expect(runtimeContract).toContain("Write the reply in the language of the request.");
  });

  it("keeps durable runtime sources of truth without stale implementation notes", () => {
    expect(runtimeContract).toContain("# Ave Runtime Assistant Contract");
    expect(runtimeContract).toContain("~/.ave/plugins/<pluginId>/data/");
    expect(runtimeContract).toContain("~/.ave/audit/*.jsonl");
    expect(runtimeContract).toContain("~/.ave/audit.log*");
    expect(runtimeContract).toContain("^[a-zA-Z_][a-zA-Z0-9_]*$");
    expect(runtimeContract).toContain("TOOL_TIMEOUT_POLICY");

    expect(runtimeContract).not.toContain("addTask");
    expect(runtimeContract).not.toMatch(/^##\s+(?:\d+\.\s+)?Quick Reference/m);
    expect(runtimeContract).not.toMatch(/^##\s+(?:\d+\.\s+)?Further Reading/m);
    expect(runtimeContract).not.toMatch(/manifest tool category/i);
    expect(runtimeContract).not.toMatch(/\b120_000\b|\b600_000\b/);
    expect(runtimeContract).not.toMatch(/architecture v\d|§\d/i);
  });

  it("fails closed when descriptor-level no-follow validation is unavailable", () => {
    expect(seedSource).toMatch(
      /fd\s*=\s*openNoFollowReadOnlyFileSync\(target\)\s*\?\?\s*null;\s*if\s*\(fd\s*===\s*null\)\s*return\s+null;/,
    );
    expect(authoritySource).toMatch(
      /function openNoFollowReadOnlyFileSync\([^)]*\): number \| undefined \{\s*const noFollow = constants\.O_NOFOLLOW;\s*if \(typeof noFollow === "number"\) return openSync\(path, constants\.O_RDONLY \| noFollow\);\s*\}/,
    );
  });
});
