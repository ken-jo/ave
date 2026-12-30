import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertNoMxcDevHolderPayload, assertSupervisorBareNamesStaged, MXC_DEV_HOLDER_MARKER, MXC_DEV_HOLDER_PINS_FILE, mxcDevHolderBuild,
  supervisorBareNames, supervisorClosure, writeMxcDevHolderPins,
} from "../../../scripts/lib/mxc-dev-holder-build.mjs";
import { MXC_DEV_HOLDER_MARKER as MAIN_MARKER } from "../mxc-dev-holder.js";
import { MXC_DEV_STAGED_IMAGE_MARKER } from "../mxc-dev-staged-image.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "mxc-dev-holder-build-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function payload(manifest: Record<string, unknown> = { mxcDevHolder: false }): string {
  const directory = join(root, "main");
  mkdirSync(join(directory, "chunks"), { recursive: true });
  writeFileSync(join(directory, "bundle-manifest.json"), JSON.stringify({ schemaVersion: 1, entry: "main.js", files: [], ...manifest }));
  writeFileSync(join(directory, "main.js"), "import './chunks/a.js';\n");
  writeFileSync(join(directory, "chunks", "a.js"), "export const a = 1;\n");
  return directory;
}

describe("development holder build flag", () => {
  it("is on only for an explicit opt-in", () => {
    expect(mxcDevHolderBuild({})).toBe(false);
    expect(mxcDevHolderBuild({ AVE_MXC_DEV_HOLDER_BUILD: "0" })).toBe(false);
    expect(mxcDevHolderBuild({ AVE_MXC_DEV_HOLDER_BUILD: "1" })).toBe(true);
    expect(() => mxcDevHolderBuild({ AVE_MXC_DEV_HOLDER_BUILD: "true" })).toThrow(/Invalid development holder build flag/u);
  });

  it("only the development launcher's main watcher opts in", () => {
    const launcher = readFileSync("scripts/run-electron-dev.mjs", "utf8");
    expect(launcher.match(/AVE_MXC_DEV_HOLDER_BUILD/gu)).toHaveLength(1);
    expect(launcher).toMatch(/spawnWatcher\("main", process\.execPath, \[resolve\(repoRoot, "scripts\/build-main-esbuild\.mjs"\), "--watch"\],\s*\{ env: \{ \.\.\.process\.env, AVE_DEV: "1", AVE_MXC_DEV_HOLDER_BUILD: "1" \} \}\);/u);
    expect(readFileSync("scripts/build-installers.mjs", "utf8")).not.toContain("AVE_MXC_DEV_HOLDER_BUILD");
    expect(readFileSync("scripts/electron-before-pack.cjs", "utf8")).toContain("assertNoMxcDevHolderPayload(join(context.packager.projectDir, \"dist\", \"src\", \"main\"))");
  });

  it("every development holder module carries the payload marker", () => {
    expect(MAIN_MARKER).toBe(MXC_DEV_HOLDER_MARKER);
    expect(MXC_DEV_STAGED_IMAGE_MARKER).toBe(MXC_DEV_HOLDER_MARKER);
  });
});

describe("release payload check", () => {
  it("passes a payload without the development holder", () => {
    expect(() => assertNoMxcDevHolderPayload(payload())).not.toThrow();
  });

  it("refuses the marker in an entry or a chunk", () => {
    const directory = payload();
    writeFileSync(join(directory, "chunks", "a.js"), `export const a = ${JSON.stringify(MXC_DEV_HOLDER_MARKER)};\n`);
    expect(() => assertNoMxcDevHolderPayload(directory)).toThrow("Development holder code is in the package payload: chunks/a.js");
    writeFileSync(join(directory, "chunks", "a.js"), "export const a = 1;\n");
    writeFileSync(join(directory, "main.js"), `console.log(${JSON.stringify(MXC_DEV_HOLDER_MARKER)});\n`);
    expect(() => assertNoMxcDevHolderPayload(directory)).toThrow("Development holder code is in the package payload: main.js");
  });

  it("refuses a build record that is not off and a pins file", () => {
    expect(() => assertNoMxcDevHolderPayload(payload({ mxcDevHolder: true }))).toThrow(/build record is not off/u);
    rmSync(join(root, "main"), { recursive: true });
    expect(() => assertNoMxcDevHolderPayload(payload({}))).toThrow(/build record is not off/u);
    rmSync(join(root, "main"), { recursive: true });
    const directory = payload();
    writeFileSync(join(directory, MXC_DEV_HOLDER_PINS_FILE), "{}");
    expect(() => assertNoMxcDevHolderPayload(directory)).toThrow(/pins are in the package payload/u);
  });

  // The same define guard and split build the main bundle uses: off drops the development module and its chunk.
  it.each([false, true])("a split build with the define %s keeps the development module only when on", async (enabled) => {
    const source = join(root, "src");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "mxc-extension-supervisor.ts"), [
      "declare const __AVE_MXC_DEV_HOLDER__: boolean;",
      "export async function run() {",
      "  if (typeof __AVE_MXC_DEV_HOLDER__ !== \"undefined\" && __AVE_MXC_DEV_HOLDER__) await (await import(\"./dev.js\")).dev();",
      "}",
    ].join("\n"));
    writeFileSync(join(source, "dev.ts"), `export const MARKER = ${JSON.stringify(MXC_DEV_HOLDER_MARKER)};\nexport function dev() { console.log(MARKER); }\n`);
    const outdir = join(root, "main");
    const result = await build({ absWorkingDir: root, entryPoints: { "mxc-extension-supervisor": join(source, "mxc-extension-supervisor.ts") },
      outdir, bundle: true, splitting: true, format: "esm", platform: "node", metafile: true, write: true, logLevel: "silent",
      chunkNames: "chunks/[name]-[hash]", minifySyntax: true, define: { __AVE_MXC_DEV_HOLDER__: String(enabled) } });
    writeFileSync(join(outdir, "bundle-manifest.json"), JSON.stringify({ mxcDevHolder: false, files: [] }));
    const closure = supervisorClosure(result.metafile, outdir, root);
    expect(closure.length).toBe(enabled ? 2 : 1);
    if (enabled) expect(() => assertNoMxcDevHolderPayload(outdir)).toThrow(/package payload: chunks\/dev-/u);
    else expect(() => assertNoMxcDevHolderPayload(outdir)).not.toThrow();
  });
});

describe("staged supervisor module resolution", () => {
  it("finds the bundle's external imports and its by-name runtime requires, minified too", async () => {
    const source = join(root, "src");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "mxc-extension-supervisor.ts"), [
      "import { createRequire } from \"node:module\";",
      "import { readFileSync } from \"node:fs\";",
      "import \"external-package/sub\";",
      "export const ffi = () => createRequire(import.meta.url)(\"koffi\");",
      "export const fs = () => createRequire(import.meta.url)(\"original-fs\");",
      "const bound = createRequire(import.meta.url);",
      "export const pty = () => bound(\"bound-package\");",
      "export const read = readFileSync;",
    ].join("\n"));
    const outdir = join(root, "main");
    const result = await build({ absWorkingDir: root, entryPoints: { "mxc-extension-supervisor": join(source, "mxc-extension-supervisor.ts") },
      outdir, bundle: true, splitting: true, format: "esm", platform: "node", metafile: true, write: true, logLevel: "silent",
      minify: true, external: ["external-package"] });
    const closure = supervisorClosure(result.metafile, outdir, root);
    const names = supervisorBareNames(result.metafile, outdir, root, closure);
    expect([...names.keys()].sort()).toEqual(["bound-package", "external-package/sub", "koffi", "node:fs", "node:module", "original-fs"]);
    expect(() => assertSupervisorBareNamesStaged(names, ["koffi", "external-package", "bound-package"])).not.toThrow();
    expect(() => assertSupervisorBareNamesStaged(names, ["koffi", "bound-package"]))
      .toThrow("Development holder supervisor code names an unstaged package: external-package/sub in mxc-extension-supervisor.js");
    expect(() => assertSupervisorBareNamesStaged(new Map([["@scope/pkg/x", "a.js"]]), ["@scope/pkg"])).not.toThrow();
    expect(() => assertSupervisorBareNamesStaged(new Map([["@scope/other", "a.js"]]), ["@scope/pkg"])).toThrow(/@scope\/other/u);
  });

  it("pins the supervisor and child code under one app map, and the packages they load in the checkout's nesting", async () => {
    const put = (relative: string, content: string) => {
      mkdirSync(join(root, relative, ".."), { recursive: true });
      writeFileSync(join(root, relative), content);
    };
    const manifest = (name: string, extra: Record<string, unknown> = {}) => JSON.stringify({ name, version: "1.0.0", ...extra });
    put("node_modules/electron/dist/electron.exe", "electron");
    put("node_modules/koffi/index.js", "koffi");
    put("node_modules/pino/package.json", manifest("pino", { dependencies: { "sonic-boom": "1", atomic: "1" }, optionalDependencies: { absent: "1" } }));
    put("node_modules/pino/index.js", "pino");
    put("node_modules/pino/node_modules/sonic-boom/package.json", manifest("sonic-boom"));
    put("node_modules/pino/node_modules/sonic-boom/index.js", "nested");
    put("node_modules/pino/node_modules/unused/package.json", manifest("unused"));
    put("node_modules/sonic-boom/package.json", manifest("sonic-boom"));
    put("node_modules/atomic/package.json", manifest("atomic"));
    put("node_modules/atomic/lib/index.js", "atomic");
    put("src/shared.ts", "export const shared = 1;");
    put("src/mxc-extension-supervisor.ts", "import { createRequire } from \"node:module\";\nimport { shared } from \"./shared.js\";\nexport const ffi = () => [shared, createRequire(import.meta.url)(\"koffi\")];");
    put("src/plugin-child-main.ts", "import pino from \"pino\";\nimport { shared } from \"./shared.js\";\nexport const log = () => [shared, pino];");
    put("src/memory-map-child.ts", "export const run = async () => (await import(\"onnxruntime-node\")).InferenceSession;");
    put("src/browser-code-sandbox-child.ts", "export const child = 1;");
    put("node_modules/onnxruntime-node/package.json", manifest("onnxruntime-node"));
    put("node_modules/onnxruntime-node/dist/index.js", "ort");
    for (const host of ["win32/x64", "win32/arm64", "linux/x64", "darwin/arm64"]) put(`node_modules/onnxruntime-node/bin/napi-v6/${host}/onnxruntime.bin`, host);
    const entryPoints = Object.fromEntries(["mxc-extension-supervisor", "plugin-child-main", "memory-map-child", "browser-code-sandbox-child"]
      .map(name => [name, join(root, `src/${name}.ts`)]));
    const outdir = join(root, "dist");
    const compile = () => build({ absWorkingDir: root, outdir, bundle: true, splitting: true, format: "esm", platform: "node", metafile: true,
      write: true, logLevel: "silent", chunkNames: "chunks/[name]-[hash]", external: ["pino", "onnxruntime-node"], entryPoints });
    const launcherPins = { sdk: { files: { "koffi/index.js": "x" }, architectures: { x64: {} } } };
    const write = async () => writeMxcDevHolderPins({ repoRoot: root, outdir, metafile: (await compile()).metafile, arch: "x64", jobSha256: "a".repeat(64), launcherPins });
    expect(await write()).toBe(true);
    const pins = JSON.parse(readFileSync(join(outdir, MXC_DEV_HOLDER_PINS_FILE), "utf8"));
    expect(pins.version).toBe(2);
    expect(Object.keys(pins.app).filter(file => !file.startsWith("chunks/"))).toEqual(["browser-code-sandbox-child.js", "memory-map-child.js",
      "mxc-extension-supervisor.js", "plugin-child-main.js"]);
    expect(Object.keys(pins.app).filter(file => file.startsWith("chunks/"))).toHaveLength(1);
    expect(Object.keys(pins.sdk)).toEqual(["koffi/index.js"]);
    // Like the installer, only this host's native binaries of a package that ships every platform's.
    expect(Object.keys(pins.modules)).toEqual(["atomic/lib/index.js", "atomic/package.json", "onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.bin",
      "onnxruntime-node/dist/index.js", "onnxruntime-node/package.json", "pino/index.js",
      "pino/node_modules/sonic-boom/index.js", "pino/node_modules/sonic-boom/package.json", "pino/package.json"]);
    put("src/plugin-child-main.ts", "import pino from \"pino\";\nimport other from \"not-installed\";\nexport const log = () => [pino, other];");
    const { metafile } = await build({ absWorkingDir: root, outdir, bundle: true, splitting: true, format: "esm", platform: "node",
      metafile: true, write: true, logLevel: "silent", external: ["pino", "onnxruntime-node", "not-installed"], entryPoints });
    expect(() => writeMxcDevHolderPins({ repoRoot: root, outdir, metafile, arch: "x64", jobSha256: "a".repeat(64), launcherPins }))
      .toThrow("Development holder package is not installed: not-installed");
  });
});

function productionSources(): { file: string; text: string }[] {
  return execFileSync("git", ["ls-files", "-z", "src", "tools", "scripts"], { encoding: "utf8" }).split("\0")
    .filter(file => /\.(?:[cm]?[jt]sx?)$/u.test(file) && !/(?:^|\/)__tests__\//u.test(file) && !/\.test\.[cm]?[jt]sx?$/u.test(file))
    .map(file => ({ file, text: readFileSync(file, "utf8") }));
}

describe("development holder structure", () => {
  const sources = productionSources();
  const referencing = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();

  it("the development hold mode has a single caller", () => {
    expect(referencing(/\{ imageSha256: digest, trustedWriters \}/u)).toEqual(["src/permissions/mxc-dev-staged-image.ts"]);
    expect(referencing(/\bcreateMxcDevStagedImageHold\b/u)).toEqual(["src/permissions/mxc-dev-staged-image.ts", "src/permissions/mxc-supervisor-bootstrap.ts"]);
    const hold = readFileSync("src/permissions/mxc-supervisor-image-hold.ts", "utf8");
    // Every other call passes at most the eight installed-mode arguments.
    for (const { file, text } of sources) {
      if (file === "src/permissions/mxc-dev-staged-image.ts") continue;
      for (const call of text.matchAll(/holdMxcSupervisorImage\(([^;]*?)\)(?:\.release)?;/gu)) {
        expect(call[1].split(",").length, file).toBeLessThanOrEqual(8);
      }
    }
    expect(hold).toContain("devStaged?: { readonly imageSha256: string; readonly trustedWriters: ReadonlySet<string> },");
  });

  it("the development modules load only behind the build define, and only the staging module sets the holder host", () => {
    expect(referencing(/mxc-dev-holder\.js"/u)).toEqual(["src/permissions/mxc-extension-process.ts"]);
    expect(referencing(/mxc-dev-staged-image\.js"/u)).toEqual(["src/permissions/mxc-supervisor-bootstrap.ts"]);
    const process = readFileSync("src/permissions/mxc-extension-process.ts", "utf8");
    expect(process).toMatch(/if \(typeof __AVE_MXC_DEV_HOLDER__ !== "undefined" && __AVE_MXC_DEV_HOLDER__ && !getHostResources\(\)\.isPackaged\) \{\s*const \{ prepareMxcDevHolder \} = await import\("\.\/mxc-dev-holder\.js"\);\s*await prepareMxcDevHolder\(getHostResources\(\)\.isPackaged\);/u);
    const supervisor = readFileSync("src/permissions/mxc-supervisor-bootstrap.ts", "utf8");
    expect(supervisor).toMatch(/typeof __AVE_MXC_DEV_HOLDER__ !== "undefined" && __AVE_MXC_DEV_HOLDER__\s*\? \(await import\("\.\/mxc-dev-staged-image\.js"\)\)/u);
    expect(referencing(/\bsetMxcDevHolderHost\(/u)).toEqual(["src/permissions/mxc-dev-holder.ts", "src/permissions/mxc-holder-host.ts"]);
  });
});
