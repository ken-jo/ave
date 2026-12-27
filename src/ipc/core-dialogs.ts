import type { OpenDialogOptions, SaveDialogOptions } from "electron";
import { desktopCalls, wireObject } from "../boot/desktop-loopback.js";
import { pickNativeFiles, pickNativeSavePath } from "../main/desktop-approval-presentation.js";

// The core asks and main shows the native dialog; a person answers in their own time.
const PERSON_DEADLINE_MS = Number.MAX_SAFE_INTEGER;

/** The window a dialog belongs to; it stands alone when that window is gone. */
const parentOf = async (id: number | undefined) => id === undefined ? null : (await import("electron")).BaseWindow.fromId(id);

const saveDialog = desktopCalls.request("core", "dialog/pickSavePath", async ({ options, parentWindowId }) => {
  const parent = await parentOf(parentWindowId);
  const shown = { ...options as SaveDialogOptions };
  const picked = parent ? await pickNativeSavePath(parent, shown) : await pickNativeSavePath(shown);
  return picked.canceled || !picked.filePath ? {} : { path: picked.filePath };
});
const openDialog = desktopCalls.request("core", "dialog/pickFiles", async ({ options, parentWindowId }) => {
  const parent = await parentOf(parentWindowId);
  const shown = { ...options as OpenDialogOptions };
  const picked = parent ? await pickNativeFiles(parent, shown) : await pickNativeFiles(shown);
  return { paths: picked.canceled ? [] : picked.filePaths };
});
const request = (options: SaveDialogOptions | OpenDialogOptions, parentWindowId?: number) =>
  ({ deadlineMs: PERSON_DEADLINE_MS, options: wireObject(options), ...(parentWindowId === undefined ? {} : { parentWindowId }) });

/** Where the person wants the file, or undefined when they cancelled. */
export const askSavePath = async (options: SaveDialogOptions, parentWindowId?: number): Promise<string | undefined> =>
  (await saveDialog(request(options, parentWindowId))).path;

/** The one path the person picked, or undefined when they cancelled. */
export const askPath = async (options: OpenDialogOptions, parentWindowId?: number): Promise<string | undefined> =>
  (await openDialog(request(options, parentWindowId))).paths[0];
