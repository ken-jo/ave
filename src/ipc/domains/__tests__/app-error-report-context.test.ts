import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ipcMain } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import type { IpcDeps } from "../../types.js";
import { registerAppHandlers } from "../app.js";

const profile = vi.hoisted(() => ({ dir: "" }));
vi.mock("electron", () => ({ ipcMain: { handle: vi.fn() }, app: { getPath: () => profile.dir } }));

let ask: (scope: string) => Promise<{ ok: boolean; context: { lines: unknown[] } | null }>;
beforeEach(() => {
  profile.dir = mkdtempSync(join(tmpdir(), "ave-report-context-"));
  vi.stubEnv("AVE_HOME", profile.dir);
  Object.assign(process, { getSystemVersion: () => "15.5" });
  mkdirSync(join(profile.dir, "logs"));
  mkdirSync(join(profile.dir, "crash-dumps"));
  const record = { level: 50, time: Date.now() - 1_000, pid: process.pid + 1, module: "ave", msg: "child process gone", type: "GPU", reason: "crashed", exitCode: 5 };
  writeFileSync(join(profile.dir, "logs", "ave-2026-01-02.log"), `${JSON.stringify(record)}\n`);
  writeFileSync(join(profile.dir, "crash-dumps", "a.dmp"), "x");
  vi.mocked(ipcMain.handle).mockReset();
  registerAppHandlers({ settingsService: { get: () => ({}) } } as unknown as IpcDeps);
  const handler = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === CHANNELS.app.errorReportContext)?.[1];
  const event = hostFrameEvent();
  Object.assign(event.sender, { mainFrame: event.senderFrame });
  ask = (scope) => handler?.(event, { scope }) as ReturnType<typeof ask>;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(process, "getSystemVersion");
  await cleanupTmpDir(profile.dir);
});

it("offers the crash of the previous run to the first window only, and still reports it", async () => {
  expect((await ask("crash-notice")).context).not.toBeNull();
  expect(await ask("crash-notice")).toEqual({ ok: true, context: null });
  expect((await ask("previous")).context?.lines).toEqual([expect.objectContaining({ facts: ["type GPU", "reason crashed", "exit 5"] })]);
});
