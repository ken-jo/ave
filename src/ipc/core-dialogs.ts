import type { OpenDialogOptions, SaveDialogOptions } from "electron";
import { desktopCalls, wireObject } from "../boot/desktop-loopback.js";
import { pickNativeFiles, pickNativeSavePath } from "../main/desktop-approval-presentation.js";

// The core asks and main shows the native dialog; a person answers in their own time.
const PERSON_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

const saveDialog = desktopCalls.request("core", "dialog/pickSavePath", async ({ options, parentWindowId }) => {
  const parent = parentWindowId === undefined ? null : (await import("electron")).BaseWindow.fromId(parentWindowId);
  const shown = { ...options as SaveDialogOptions };
  const picked = parent ? await pickNativeSavePath(parent, shown) : await pickNativeSavePath(shown);
  return picked.canceled || !picked.filePath ? {} : { path: picked.filePath };
});

/** Where the person wants the file, or undefined when they cancelled. */
export const askSavePath = async (options: SaveDialogOptions, parentWindowId?: number): Promise<string | undefined> =>
  (await saveDialog({ deadlineMs: PERSON_DEADLINE_MS, options: wireObject(options), ...(parentWindowId === undefined ? {} : { parentWindowId }) })).path;

const openDialog = desktopCalls.request("core", "dialog/pickFiles", async ({ options }) => {
  const picked = await pickNativeFiles({ ...options as OpenDialogOptions });
  return { paths: picked.canceled ? [] : picked.filePaths };
});

/** The one path the person picked, or undefined when they cancelled. */
export const askPath = async (options: OpenDialogOptions): Promise<string | undefined> =>
  (await openDialog({ deadlineMs: PERSON_DEADLINE_MS, options: wireObject(options) })).paths[0];
