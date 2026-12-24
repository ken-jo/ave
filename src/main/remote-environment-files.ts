/** The files of Ave's own screen, for a browser view on another computer. */
import { readdir, readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { encodeRemote, REMOTE_PAGE_START_META, type RemotePageStart } from "../shared/remote-environment-wire.js";
import { runtimeAssetPath } from "./main-paths.js";

const TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
  ".woff2": "font/woff2", ".wasm": "application/wasm",
};
/** Compiled parts of the main process lie next to the screen's files. */
const SCREEN_FILE = /^(?:[\w.-]+|(?:renderer|assets|fonts)\/[\w./-]+)$/;
const PRELOAD_SCRIPT = "preload.js";
const HEADERS = { "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin", "referrer-policy": "same-origin" };

interface ScreenFile { readonly tag: string; readonly zipped: Buffer; readonly type: string }
/** They do not change while Ave runs. */
const files = new Map<string, Promise<ScreenFile | null>>();

/** The preload as it was built, each file as a function that the page calls with its stand-in for Electron. */
async function preloadScript(): Promise<string> {
  const main = runtimeAssetPath("preload.cjs");
  const names = ["preload.cjs", ...(await readdir(resolve(main, ".."))).filter((name) => /^\d+\.preload\.cjs$/.test(name))];
  const parts = await Promise.all(names.map(async (name) =>
    `${JSON.stringify(`./${name}`)}: function (module, exports, require, process, global) {${await readFile(runtimeAssetPath(name), "utf8")}\n}`));
  return `globalThis.avePreloadFiles = {${parts.join(",\n")}};`;
}

async function load(path: string): Promise<ScreenFile | null> {
  const type = TYPES[extname(path)];
  if (type === undefined || !SCREEN_FILE.test(path)) return null;
  const root = runtimeAssetPath(".");
  const file = resolve(root, path);
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
  const content = path === PRELOAD_SCRIPT ? Buffer.from(await preloadScript()) : await readFile(file).catch(() => null);
  return content && { type, tag: `"${sha256Hex(content)}"`, zipped: await promisify(gzip)(content) };
}

/** False when there is no such file. */
export async function sendScreenFile(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  let found = files.get(path);
  if (!found) {
    found = load(path);
    const loading = found;
    // Only what exists is kept, so made-up names take no room.
    void loading.then((file) => { if (file) files.set(path, loading); }, () => undefined);
  }
  const file = await found;
  if (!file) return false;
  const known = req.headers["if-none-match"] === file.tag;
  res.writeHead(known ? 304 : 200, {
    ...HEADERS, "cache-control": "private, no-cache", etag: file.tag,
    ...(known ? {} : { "content-type": file.type, "content-encoding": "gzip", "content-length": file.zipped.length }),
  });
  res.end(known ? undefined : file.zipped);
  return true;
}

const RENDERER_SCRIPT = '<script type="module" src="./renderer.js"></script>';

/** The document of a normal window, which may talk to where it came from and first gets the stand-in for its preload. */
export async function sendScreenDocument(res: ServerResponse, start: RemotePageStart): Promise<void> {
  const html = await readFile(runtimeAssetPath("index.html"), "utf8");
  if (!html.includes(RENDERER_SCRIPT) || !html.includes("connect-src 'none'")) throw new Error("remote-environment-document-changed");
  const content = encodeRemote(start).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  res.writeHead(200, {
    ...HEADERS, "cache-control": "no-store", "content-type": "text/html; charset=utf-8",
    "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY",
  });
  res.end(html.replaceAll("connect-src 'none'", "connect-src 'self'").replace(RENDERER_SCRIPT, () => [
    `<meta name="${REMOTE_PAGE_START_META}" content="${content}">`,
    `<script src="./${PRELOAD_SCRIPT}"></script>`,
    '<script type="module" src="./remote-environment-page.js"></script>',
    RENDERER_SCRIPT,
  ].join("\n    ")));
}
