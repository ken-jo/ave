import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, type BaseWindow, clipboard, ClipboardItem, shell } from "electron";
import { COPY_FILE_BYTES, type TranscriptTransfer, type TransferResult } from "../shared/transcript-blocks.js";
import { assertAveHomeRuntimeBoundary, AVE_HOME_RUNTIME_DIRECTORY } from "../shared/ave-home.js";
import { openFeatureNamespace } from "./storage/feature-namespace.js";
import { pickNativeSavePath } from "./desktop-approval-presentation.js";

const runtime = openFeatureNamespace(AVE_HOME_RUNTIME_DIRECTORY, undefined, { role: "ordinary" });
const LIFETIME = 24 * 60 * 60 * 1000;
const NAME = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.txt$/;
const receipts = new WeakMap<AbortSignal, Map<string, { session: string; created: number }>>();
const refused = { ok: false, error: "transfer-failed" } as const;

function copyFolder() {
  const profile = createHash("sha256").update(app.getPath("userData")).digest("hex").slice(0, 16);
  return `transcript-copies-${profile}`;
}

async function directory() {
  assertAveHomeRuntimeBoundary();
  const root = join(runtime.dir, copyFolder());
  if (!(await lstat(root)).isDirectory()) throw new Error("Invalid transcript copy directory");
  return root;
}

export async function expireTranscriptCopies() {
  const root = await directory();
  let next = Infinity;
  for (const name of await readdir(root)) {
    if (!NAME.test(name)) continue;
    const path = join(root, name);
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile() || stat.nlink !== 1) continue;
    const left = stat.mtimeMs + LIFETIME - Date.now();
    if (left <= 0) await unlink(path).catch(() => {});
    else next = Math.min(next, left);
  }
  if (Number.isFinite(next)) {
    setTimeout(() => { void expireTranscriptCopies().catch(() => {}); }, Math.min(next, LIFETIME)).unref();
  }
}

async function publish(path: string) {
  await clipboard.write([new ClipboardItem({ "text/uri-list": pathToFileURL(path).href })]);
  return true;
}

export async function transferTranscript(
  request: TranscriptTransfer, document: AbortSignal, window: BaseWindow, current: () => boolean,
  publishFile = publish,
): Promise<TransferResult> {
  const active = () => !document.aborted && !window.isDestroyed() && window.isFocused() && current();
  try {
    if (!active()) return refused;
    if (request.action === "save") {
      const result = await pickNativeSavePath(window, { defaultPath: "transcript.txt", filters: [{ name: "Text", extensions: ["txt"] }] });
      if (!result.filePath || result.canceled) return { ok: false, error: "cancelled" };
      if (!active() || !result.filePath.toLowerCase().endsWith(".txt")) return refused;
      await writeFile(result.filePath, request.text, { encoding: "utf8", mode: 0o600 });
      return { ok: true };
    }
    const files = receipts.get(document) ?? new Map();
    if (request.action === "show") {
      const file = files.get(request.receipt);
      if (!file || file.session !== request.sessionId || file.created + LIFETIME <= Date.now()) return refused;
      const path = join(await directory(), `${request.receipt}.txt`);
      if (!(await lstat(path)).isFile() || !active()) return refused;
      shell.showItemInFolder(path);
      return { ok: true };
    }
    if (Buffer.byteLength(request.text) <= COPY_FILE_BYTES) return refused;
    assertAveHomeRuntimeBoundary();
    const folder = copyFolder();
    const root = await runtime.childDir(folder);
    const receipt = randomUUID();
    const name = `${receipt}.txt`;
    const path = join(root, name);
    const fd = await runtime.createFile(`${folder}/${name}`);
    let sent = false;
    try {
      try { await fd.writeFile(request.text, "utf8"); } finally { await fd.close(); }
      if (!active() || !await publishFile(path)) return refused;
      sent = true;
      files.set(receipt, { session: request.sessionId, created: Date.now() });
      receipts.set(document, files);
      setTimeout(() => {
        files.delete(receipt);
        void unlink(path).catch(() => {});
      }, LIFETIME).unref();
      return { ok: true, receipt };
    } finally { if (!sent) await unlink(path).catch(() => {}); }
  } catch { return refused; }
}
