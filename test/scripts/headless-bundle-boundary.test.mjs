import { test } from "node:test";
import assert from "node:assert/strict";
import { assertHeadlessBundleBoundary, HEADLESS_CHILD_ENTRY_POINTS } from "../../scripts/lib/headless-bundle-boundary.mjs";

function graph() {
  return {
    inputs: {
      "src/headless.ts": { imports: [{ path: "src/core.ts", kind: "dynamic-import" }] },
      "src/core.ts": { imports: [{ path: "node:fs", external: true }] },
    },
    outputs: {
      "dist/headless.js": { entryPoint: "src/headless.ts", bytes: 20, imports: [{ path: "./chunks/core.js", kind: "dynamic-import" }] },
      "dist/chunks/core.js": { bytes: 30, imports: [{ path: "node:fs", external: true }] },
    },
  };
}

test("inventories the whole emitted lazy closure", () => {
  const result = assertHeadlessBundleBoundary(graph());
  assert.deepEqual(result.files, [{ path: "chunks/core.js", bytes: 30 }, { path: "headless.js", bytes: 20 }]);
  assert.deepEqual(result.externals, ["node:fs"]);
});

test("rejects a desktop dependency even behind a lazy source import", () => {
  const input = graph();
  input.inputs["src/core.ts"].imports.push({ path: "electron", external: true });
  assert.throws(() => assertHeadlessBundleBoundary(input), /headless-desktop-dependency/);
});

test("rejects a desktop dependency introduced by emitted shared chunks", () => {
  const input = graph();
  input.outputs["dist/chunks/core.js"].imports.push({ path: "electron-updater", external: true });
  assert.throws(() => assertHeadlessBundleBoundary(input), /headless-desktop-dependency/);
});

test("inventories the separate decoder entry and its external dependency", () => {
  const input = graph();
  input.inputs["src/tools/image-preparation-child.ts"] = { imports: [{ path: "sharp", external: true }] };
  input.outputs["dist/image-preparation-child.js"] = { entryPoint: "src/tools/image-preparation-child.ts", bytes: 40, imports: [{ path: "sharp", external: true }] };
  const result = assertHeadlessBundleBoundary(input, "src/headless.ts", ["src/tools/image-preparation-child.ts"]);
  assert.ok(result.files.some((file) => file.path === "image-preparation-child.js"));
  assert.ok(result.externals.includes("sharp"));
  input.inputs["src/tools/image-preparation-child.ts"].imports.push({ path: "electron", external: true });
  assert.throws(() => assertHeadlessBundleBoundary(input, "src/headless.ts", ["src/tools/image-preparation-child.ts"]), /headless-desktop-dependency/);
});

test("rejects a missing owned child entry instead of omitting it from the artifact", () => {
  assert.throws(() => assertHeadlessBundleBoundary(graph(), "src/headless.ts", ["src/tools/image-preparation-child.ts"]), /headless-child-entry-missing/);
});

test("includes the document parser and its lazy page reader in the server inventory", () => {
  const input = graph();
  const parser = "src/tools/preview-document-child-main.ts";
  assert.equal(HEADLESS_CHILD_ENTRY_POINTS["preview-document-child-main"], parser);
  input.inputs[parser] = { imports: [{ path: "src/tools/page-document-reader.ts", kind: "dynamic-import" }] };
  input.inputs["src/tools/page-document-reader.ts"] = { imports: [] };
  input.outputs["dist/preview-document-child-main.js"] = { entryPoint: parser, bytes: 40, imports: [{ path: "./chunks/page.js", kind: "dynamic-import" }] };
  input.outputs["dist/chunks/page.js"] = { bytes: 10, imports: [] };
  const result = assertHeadlessBundleBoundary(input, "src/headless.ts", [parser]);
  assert.ok(result.files.some(file => file.path === "preview-document-child-main.js"));
  assert.ok(result.files.some(file => file.path === "chunks/page.js"));
});
