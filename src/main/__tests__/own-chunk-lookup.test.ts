import { expect, it } from "vitest";
import { ownChunkUrl } from "../own-chunk-lookup.js";

const BUILD = "file:///C:/Ave%20App/resources/app.asar/dist/src/main/";

it.each([
  ["./chunks/a-1.js", "app-entry.js", "chunks/a-1.js"],
  ["./b-2.js", "chunks/a-1.js", "chunks/b-2.js"],
  ["../main.js", "chunks/a-1.js", "main.js"],
])("answers %s from %s inside the build", (specifier, parent, found) => {
  expect(ownChunkUrl(specifier, `${BUILD}${parent}`, BUILD)).toBe(`${BUILD}${found}`);
});

it.each([
  ["zod", `${BUILD}main.js`],
  ["node:fs", `${BUILD}main.js`],
  ["../../../node_modules/zod/index.js", `${BUILD}main.js`],
  ["./data.json", `${BUILD}main.js`],
  ["./a%2e.js", `${BUILD}main.js`],
  ["./a.js?x", `${BUILD}main.js`],
  [`${BUILD}main.js`, `${BUILD}main.js`],
  ["./a.js", "file:///C:/plugins/dist/src/main/x.js"],
  ["./a.js", undefined],
])("leaves %s from %s to the normal lookup", (specifier, parent) => {
  expect(ownChunkUrl(specifier, parent, BUILD)).toBeNull();
});
