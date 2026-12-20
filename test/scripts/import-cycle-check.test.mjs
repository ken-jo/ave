import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  findRuntimeImportCycles,
  normalizeDisplayPath,
} from "../../scripts/check-import-cycles.mjs";

const cycleChecker = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/check-import-cycles.mjs",
);

test("detects runtime cycles while ignoring type-only edges", () => {
  const root = mkdtempSync(join(tmpdir(), "ave-import-cycles-"));
  try {
    mkdirSync(join(root, "acyclic"));
    writeFileSync(join(root, "a.ts"), 'import { b } from "./b.js"; export const a = b;\n');
    writeFileSync(join(root, "b.ts"), 'export { c as b } from "./c.js";\n');
    writeFileSync(join(root, "c.ts"), 'import { a } from "./a.js"; export const c = a;\n');
    writeFileSync(
      join(root, "types.ts"),
      'import type { value } from "./acyclic/consumer.js"; export interface Shape { value: typeof value.value }\n',
    );
    writeFileSync(
      join(root, "acyclic", "consumer.ts"),
      'import type { Shape } from "../types.js"; export const value: Shape = { value: "ok" }; export { type Shape as ReexportedShape } from "../types.js";\n',
    );
    assert.deepEqual(findRuntimeImportCycles(root), [{
      members: ["a.ts", "b.ts", "c.ts"],
      edges: ["a.ts -> b.ts", "b.ts -> c.ts", "c.ts -> a.ts"],
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detects cycles through package import aliases and self-imports", () => {
  const packageRoot = mkdtempSync(join(tmpdir(), "ave-import-alias-cycles-"));
  const root = join(packageRoot, "src");
  try {
    mkdirSync(join(root, "lib"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
      type: "module",
      imports: { "#lib/*": "./src/lib/*.ts" },
    }));
    writeFileSync(join(root, "entry.ts"), 'import { helper } from "#lib/helper"; export const entry = helper;\n');
    writeFileSync(join(root, "lib", "helper.ts"), 'import { entry } from "../entry.js"; export const helper = entry;\n');
    writeFileSync(join(root, "self.ts"), 'import { self } from "./self.js"; export { self };\n');

    assert.deepEqual(findRuntimeImportCycles(root), [
      {
        members: ["entry.ts", "lib/helper.ts"],
        edges: ["entry.ts -> lib/helper.ts", "lib/helper.ts -> entry.ts"],
      },
      {
        members: ["self.ts"],
        edges: ["self.ts -> self.ts"],
      },
    ]);
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test("substitutes every package-import wildcard literally", () => {
  const packageRoot = mkdtempSync(join(tmpdir(), "ave-import-repeated-wildcard-"));
  const root = join(packageRoot, "src");
  try {
    mkdirSync(join(root, "features", "$&"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
      type: "module",
      imports: { "#feature/*": "./src/features/*/*.ts" },
    }));
    writeFileSync(
      join(root, "entry.ts"),
      'import { feature } from "#feature/$&"; export const entry = feature;\n',
    );
    writeFileSync(
      join(root, "features", "$&", "$&.ts"),
      'import { entry } from "../../entry.js"; export const feature = entry;\n',
    );

    assert.deepEqual(findRuntimeImportCycles(root), [{
      members: ["entry.ts", "features/$&/$&.ts"],
      edges: ["entry.ts -> features/$&/$&.ts", "features/$&/$&.ts -> entry.ts"],
    }]);
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test("normalizes Windows diagnostics to portable separators", () => {
  assert.equal(normalizeDisplayPath("lib\\helper.ts", "\\"), "lib/helper.ts");
});

test("CLI rejects a cyclic source tree with a stable diagnostic", () => {
  const root = mkdtempSync(join(tmpdir(), "ave-import-cycle-cli-"));
  try {
    writeFileSync(join(root, "a.ts"), 'import { b } from "./b.js"; export const a = b;\n');
    writeFileSync(join(root, "b.ts"), 'import { a } from "./a.js"; export const b = a;\n');

    const result = spawnSync(process.execPath, [cycleChecker, root], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^\[import-cycles\] FAIL cycles=1/mu);
    assert.match(result.stderr, /cycle 1: a\.ts, b\.ts/u);
    assert.match(result.stderr, /a\.ts -> b\.ts/u);
    assert.match(result.stderr, /b\.ts -> a\.ts/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects package imports, re-exports, lazy access and retired terminal routes", async () => {
  const { parseSourceTexts } = await import("../../scripts/lib/ts7-ast.mjs");
  const { posixRuntimeBoundaryViolations } = await import("../../scripts/lib/posix-runtime-boundary.mjs");
  const packageName = "@anthropic-ai/sandbox-runtime";
  const fixtures = new Map([
    ["boot.ts", `import "${packageName}/dist/sandbox/sandbox-manager.js";`],
    ["permissions/proxy.ts", `export * from "${packageName}";`],
    ["permissions/deferred.ts", `void import("${packageName}");`],
    ["permissions/resolve.ts", `require.resolve("${packageName}/package.json");`],
    ["permissions/windows-wrap-utils.ts", `export function lazy() { return import("${packageName}"); }`],
    ["main/terminal/route.ts", 'const route = { lane: "agent", substrate: "os-sandbox" };'],
    ["shared/terminal-session.ts", 'interface Route { "lane": "agent" }'],
    ["main/app-shutdown.ts", "loadSandboxManager();"],
    ["permissions/types.ts", `import type { Type } from "${packageName}"; type Config = typeof import("${packageName}");`],
    ["permissions/os-sandbox.ts", `async function loadSandboxManager() {
      if (process.platform !== "win32") throw new Error("Windows required");
      return await import("${packageName}");
    }`],
  ]);
  const sources = parseSourceTexts(fixtures);
  assert.equal(sources.size, fixtures.size);
  for (const [file, source] of sources) {
    const errors = posixRuntimeBoundaryViolations(file, source);
    assert.equal(errors.length, file === "main/terminal/route.ts" ? 2
      : file === "permissions/types.ts" ? 2 : 1, file);
  }
});

test("rejects the retired package even from Windows-only code", async (t) => {
  const { parseSourceTexts } = await import("../../scripts/lib/ts7-ast.mjs");
  const { posixRuntimeBoundaryViolations } = await import("../../scripts/lib/posix-runtime-boundary.mjs");
  const packageName = "@anthropic-ai/sandbox-runtime";
  const aclImport = `import { admittedWindowsEntry, expandWindowsFsPaths } from "${packageName}/dist/sandbox/windows-sandbox-utils.js";`;
  const recoveryImport = `import { setWindowsAclRecoveryListener, type WindowsAclRecoveryReport } from "${packageName}/dist/sandbox/windows-sandbox-utils.js";`;
  const recoverySource = parseSourceTexts(new Map([["permissions/os-sandbox.ts", recoveryImport]])).get("permissions/os-sandbox.ts");
  assert.equal(posixRuntimeBoundaryViolations("permissions/os-sandbox.ts", recoverySource).length, 1);
  const cases = [
    ["additional Windows-guarded loader", "permissions/os-sandbox.ts", `async function extraWindowsLoad() {
      if (process.platform !== "win32") throw new Error("Windows required");
      return await import("${packageName}");
    }`, /retired package specifier/u],
    ["retired policy import", "permissions/windows-stamp-targets.ts", aclImport, /retired package specifier/u],
    ["retired policy import in the recovery owner", "permissions/os-sandbox.ts", aclImport, /retired package specifier/u],
    ["type-only re-export", "permissions/types.ts", `export type { Type } from "${packageName}";`, /retired package specifier/u],
    ["former Windows package lookup", "permissions/os-sandbox.ts",
      `function windowsVendorWriteDenyPath() { if (process.platform !== "win32") throw new Error(); return createRequire(import.meta.url).resolve("${packageName}/package.json"); }`,
      /retired package specifier/u],
    ["assembled import specifier", "permissions/assembled.ts",
      'const scope = "@anthropic-ai"; void import(scope + "/sandbox-runtime");', /non-literal module specifier/u],
    ["non-literal require alias", "permissions/assembled-require.ts",
      'import { createRequire as bind } from "node:module"; const load = bind(import.meta.url); load(specifier);', /non-literal module specifier/u],
    ["absolute package path", "permissions/absolute.ts",
      `void import("/app/node_modules/${packageName}/dist/index.js");`, /retired package specifier/u],
    ["absolute path in a static import", "permissions/absolute-import.ts",
      'import "file:///app/node_modules/example/index.js";', /absolute module specifier/u],
  ];
  for (const [title, file, code, error] of cases) {
    await t.test(title, () => {
      const source = parseSourceTexts(new Map([[file, code]])).get(file);
      const violations = posixRuntimeBoundaryViolations(file, source);
      assert.equal(violations.length, 1);
      assert.match(violations[0], error);
    });
  }
});

test("keeps the core protocol self-contained, type-only imports included", async (t) => {
  const { parseSourceTexts } = await import("../../scripts/lib/ts7-ast.mjs");
  const { coreProtocolBoundaryViolations, createCoreProtocolBoundary } = await import("../../scripts/lib/core-protocol-boundary.mjs");
  const violationsOf = (file, code) =>
    coreProtocolBoundaryViolations(file, parseSourceTexts(new Map([[file, code]])).get(file));
  const rejected = [
    ["Electron", 'import { app } from "electron";', /imports electron/u],
    ["type-only Electron", 'import type { BrowserWindow } from "electron";', /imports electron/u],
    ["a Node builtin", 'import { readFileSync } from "node:fs";', /imports node:fs/u],
    ["main", 'import { x } from "../main/app-state.js";', /outside core-protocol/u],
    ["type-only IPC", 'import type { Channel } from "../ipc/channels.js";', /outside core-protocol/u],
    ["an engine re-export", 'export type { PlatformConversationEvent } from "../engine/conversation-platform-protocol.js";', /outside core-protocol/u],
    ["an engine import type", 'type E = import("../engine/turn/types.js").TurnCallbacks;', /outside core-protocol/u],
    ["a dynamic import", 'void import("../main.js");', /outside core-protocol/u],
    ["a require", 'const e = require("electron");', /imports electron/u],
    ["an import-equals", 'import e = require("electron");', /imports electron/u],
    ["a computed specifier", 'const name = "electron"; void import(name);', /non-literal module specifier/u],
    ["a path that climbs back in from outside", 'import "../../src/core-protocol/json.js";', /outside core-protocol/u],
    ["a Node types reference", '/// <reference types="node" />\nexport {};', /triple-slash directive \/\/\/ <reference types="node" \/>/u],
    ["a path reference", '/// <reference path="../main/globals.d.ts" />\nexport {};', /triple-slash directive/u],
    ["the Buffer global", 'export const size = (text: string) => Buffer.byteLength(text);', /Node global Buffer/u],
    ["the process global", 'export const pid = process.pid;', /Node global process/u],
    ["a Buffer type", 'export type Bytes = Buffer;', /Node global Buffer/u],
    ["a shorthand process", 'export const env = { process };', /Node global process/u],
  ];
  for (const [title, code, error] of rejected) {
    await t.test(`rejects ${title}`, () => {
      const violations = violationsOf("core-protocol/framing.ts", code);
      assert.equal(violations.length, 1, violations.join("\n"));
      assert.match(violations[0], error);
    });
  }
  await t.test("accepts sibling imports and leaves tests and other directories alone", () => {
    assert.deepEqual(violationsOf("core-protocol/framing.ts", 'import type { JsonValue } from "./json.js";'), []);
    assert.deepEqual(violationsOf("core-protocol/framing.ts",
      'interface P { process: string; Buffer(): void } const x = { process: 1 }; void x.process; enum E { Buffer }'), []);
    assert.deepEqual(violationsOf("core-protocol/framing.ts", "// a /// <reference> mid-line is only a comment\nexport {};"), []);
    assert.deepEqual(violationsOf("core-protocol/__tests__/parity.test.ts", 'import "../../engine/turn/types.js";'), []);
    assert.deepEqual(violationsOf("main/app-state.ts", 'import "electron";'), []);
  });
  await t.test("passes the real tree", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");
    const boundary = createCoreProtocolBoundary();
    findRuntimeImportCycles(root, (file, source) => boundary.inspect(file, source));
    assert.deepEqual(boundary.finish(), []);
  });
  await t.test("fails a scan rooted anywhere but src instead of passing vacuously", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/core-protocol");
    const boundary = createCoreProtocolBoundary();
    findRuntimeImportCycles(root, (file, source) => boundary.inspect(file, source));
    const found = boundary.finish();
    assert.equal(found.length, 1);
    assert.match(found[0], /never reached core-protocol\/index\.ts; run the boundary check with src as the root/u);
  });
  await t.test("the CLI reports the wrong root as a failure", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-core-protocol-root-"));
    try {
      writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
      const result = spawnSync(process.execPath, [cycleChecker, root], { encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /\[core-protocol-boundary\] FAIL\n.*never reached core-protocol\/index\.ts/u);
      assert.match(result.stdout, /\[import-cycles\] OK/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
