import { win32 } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { aveHome } from "../../shared/ave-home.js";
import { assertPathRuntimeFolderBoundary, initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";

installVerifiedAveHomePrivacy();
const hostPlatform = process.platform;
const FOLDER = "E:\\tools\\nodejs";

beforeEach(async () => {
  setProcessPlatform("darwin");
  await initializeOsSandbox({ denyRead: ["E:\\tools\\nodejs\\private", "E:\\denied"] }, async () => false);
  setProcessPlatform("win32");
});
afterEach(async () => {
  setProcessPlatform("darwin");
  await resetOsSandbox();
  setProcessPlatform(hostPlatform);
});

it.runIf(hostPlatform === "win32")("accepts a program folder that holds a user deny and refuses one that a user deny covers", () => {
  expect(() => assertPathRuntimeFolderBoundary(FOLDER, ["D:\\work"])).not.toThrow();
  expect(() => assertPathRuntimeFolderBoundary("E:\\denied\\nodejs", [])).toThrow();
});

it.runIf(hostPlatform === "win32").each([
  ["at", FOLDER], ["above", "E:\\Tools"], ["inside", win32.join(FOLDER, "node_modules")],
])("refuses a writable folder %s the program folder", (_case, writable) => {
  expect(() => assertPathRuntimeFolderBoundary(FOLDER, [writable])).toThrow();
});

it.runIf(hostPlatform === "win32")("refuses a folder inside the Ave home", () => {
  expect(() => assertPathRuntimeFolderBoundary(win32.join(aveHome(), "bin"), [])).toThrow();
});
