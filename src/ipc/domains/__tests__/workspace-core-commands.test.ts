import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import { configureHostResources } from "../../../main/host-resources.js";
import { canonicalizePathForMatch } from "../../../permissions/sensitive-paths.js";
import { ensureAveHomePrivate } from "../../../shared/ave-home.js";
import { setAveHomeConfigurationOwner } from "../../../shared/ave-home-configuration-access.js";
import { expectForeignFramesRefused, pageInvoker } from "./test-helpers.js";

const handlers = new Map<string, (...args: never[]) => unknown>();
const electron = vi.hoisted(() => ({ open: vi.fn(), reveal: vi.fn() }));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: never[]) => unknown) => handlers.set(channel, handler) },
  dialog: { showOpenDialog: electron.open },
  shell: { showItemInFolder: electron.reveal },
  BaseWindow: { fromId: (id: number) => id === 7 ? { window: id } : null },
}));

import { registerWorkspaceHandlers } from "../workspace.js";

const invoke = pageInvoker(handlers);
const { workspace } = CHANNELS;
const page = (id: number) => ({ ...hostFrameEvent(), sender: { ...hostFrameEvent().sender, id } });
let root: string;
const savedHome = process.env.AVE_HOME;
const savedCwd = process.cwd();
const register = (windowId?: number) => registerWorkspaceHandlers({
  getMainWindow: () => windowId === undefined ? null : { id: windowId }, conversationLoop: { permissionManager: { prunePathGrantsUnderRoot: async () => [] } },
  routinesStore: { revokeWorkspaceRoot: async () => {} }, memoryManager: { sessions: { detachSessionsFromProject: () => 0 } },
} as never);

// As main does at start-up: on Windows the settings folder is checked by a helper program found there.
beforeAll(() => configureHostResources({ resourcePath: join(savedCwd, "resources"), isPackaged: false }));
beforeEach(async () => {
  setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  handlers.clear();
  electron.open.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
  electron.reveal.mockReset();
  root = await realpath(await mkdtemp(join(tmpdir(), "ave-workspace-core-")));
  await mkdir(join(root, "project"));
  await writeFile(join(root, "project", "notes.txt"), "hello");
  setFixtureOwner(root);
  ensureAveHomePrivate(join(root, "home"));
  process.env.AVE_HOME = join(root, "home");
  process.chdir(join(root, "project"));
});
afterEach(async () => {
  setAveHomeConfigurationOwner(undefined);
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.AVE_HOME; else process.env.AVE_HOME = savedHome;
  await rm(root, { recursive: true, force: true });
});

it("project folders refuse a foreign page on every registered channel and send the core nothing", async () => {
  register();
  await expectForeignFramesRefused(handlers, 12, Object.fromEntries([...handlers.keys()].map(channel => [channel, "unauthorized"])));
  expect(electron.open).not.toHaveBeenCalled();
  expect(electron.reveal).not.toHaveBeenCalled();
});

it.each([["over its window", 7, [{ window: 7 }]], ["alone once that window is gone", 8, []], ["alone without one", undefined, []]] as const)(
  "asks for a folder %s", async (_name, windowId, parent) => {
    register(windowId);
    expect(await invoke(workspace.pickRoot, page(1))).toMatchObject({ ok: true, canceled: true });
    expect(electron.open).toHaveBeenCalledExactlyOnceWith(...parent, expect.objectContaining({ properties: ["openDirectory", "createDirectory"] }));
  });

it("gives a dropped folder's token to the page that dropped it, for one use and only for that folder", async () => {
  register();
  const dropped = join(root, "dropped");
  await mkdir(dropped);
  const drop = async () => ((await invoke(workspace.dropPrepare, page(1), dropped)) as { ackToken: string }).ackToken;
  const stolen = await drop();
  expect(await invoke(workspace.pickRoot, page(2), { ackToken: stolen })).toEqual({ ok: false, error: "ack-unknown" });
  const ackToken = await drop();
  expect(await invoke(workspace.pickRoot, page(1), { ackToken, path: join(root, "home"), asker: 2 })).toMatchObject({ ok: true, added: canonicalizePathForMatch(dropped) });
  expect(await invoke(workspace.pickRoot, page(1), { ackToken })).toEqual({ ok: false, error: "ack-unknown" });
  expect(electron.open).not.toHaveBeenCalled();
});

it("shows only a file the core lets the person read, and tells the page nothing about the path", async () => {
  register();
  const file = join(root, "project", "notes.txt");
  expect(await invoke(workspace.reveal, page(1), file)).toEqual({ ok: true });
  expect(electron.reveal).toHaveBeenCalledExactlyOnceWith(file);
  await writeFile(join(root, "outside.txt"), "x");
  expect(await invoke(workspace.reveal, page(1), join(root, "outside.txt"))).toMatchObject({ ok: false, error: "path-not-allowed" });
  expect(electron.reveal).toHaveBeenCalledOnce();
});
