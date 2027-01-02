import { mkdtempSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type * as Os from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// The built-in object itself: what a spy on it replaces reaches the guard's import as well.
const os = createRequire(import.meta.url)("node:os") as typeof Os;
const realHome = join(os.userInfo().homedir, ".ave");
const replacedAccount = () => {
  const account = mkdtempSync(join(os.tmpdir(), "ave-guard-account-"));
  const spy = vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), homedir: account });
  syncBuiltinESMExports();
  return { home: join(account, ".ave"), restore: () => { spy.mockRestore(); syncBuiltinESMExports(); } };
};
const loadGuard = async () => {
  vi.resetModules();
  return (await import("./support/ave-home-isolation-guard.js")).checkResolvedAveHome;
};
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

it("asks a replaced userInfo although the real account home is already kept", async () => {
  const check = await loadGuard();
  expect(() => check(realHome)).toThrow();
  const { home, restore } = replacedAccount();
  expect(() => check(home)).toThrow();
  restore();
  expect(() => check(home)).not.toThrow();
  expect(() => check(realHome)).toThrow();
});

it("keeps no answer of a userInfo that was replaced before the guard loaded", async () => {
  const { home, restore } = replacedAccount();
  const check = await loadGuard();
  expect(() => check(home)).toThrow();
  restore();
  expect(() => check(home)).not.toThrow();
  expect(() => check(realHome)).toThrow();
});
