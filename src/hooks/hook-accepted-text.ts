// The text of a hook as the person accepted it, kept so that a later review can show what changed.
// It is shown, never judged by: the hash in the list of accepted hooks alone decides whether a hook runs.
// A kept text that is missing, damaged or of another acceptance only means that there is no difference to show.
import { readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { createLogger } from "../lib/logger.js";
import { t } from "../i18n/index.js";
import { addressForDisplay } from "../shared/git-marketplace.js";
import { homeAsTilde } from "../shared/home-tilde.js";
import { bindAveHomeFilesSync, writeAveHomeAuthorityFileAsync } from "../shared/ave-home-authority.js";
import { HOOKS_CONFIG_FILENAME, loadHookConfig } from "./hook-config-trust.js";
import { disabledHookOriginalName } from "./hook-disable-state.js";
import { ACCEPTED_TEXT_DIR } from "./hook-discovery.js";

const log = createLogger("hook-accepted-text");

/** Text only, and no more than this for one file and for one hook (owner decision 2027-01-02). */
export const KEPT_TEXT_FILE_BYTES = 64 * 1024;
export const KEPT_TEXT_HOOK_BYTES = 256 * 1024;

/** One file the hook's hash covers: its text, or why there is none to show. */
export interface HookTextFile {
  name: string;
  text?: string;
  omitted?: "too-large" | "not-text" | "unreadable";
}

/** Kept and compared, never shown: the check of the file's whole text, so that a change in a hidden part of an address is not read as no change. */
interface CheckedTextFile extends HookTextFile { check?: string }

/** What a changed hook's row shows. `before` is absent when nothing was kept for the accepted content. */
export interface HookChange {
  compared: boolean;
  files: Array<{ name: string; before?: string; after?: string; omitted?: HookTextFile["omitted"];
    // The shown text is the same then and now, but a hidden part of an address in it is not.
    hiddenChanged?: true;
    // The file's text is not shown (`omitted`), and the file is not what it was at the acceptance.
    omittedChanged?: true }>;
}

interface KeptText { schemaVersion: 1; sha256: string; files: CheckedTextFile[] }

// An address ends where the shell takes over (`$`, a backtick, `(`, `{`): what a command puts into an address is the
// command's text, and stays readable.
const ADDRESS = /\bhttps?:\/\/[^\s"'<>\\$`({]+/giu;

/** An address keeps where it goes; the rest of it can hold a secret, and no copy or screen of Ave gets it. */
const withoutAddressSecrets = (text: string): string => text.replace(ADDRESS, (url) => {
  const where = addressForDisplay(url);
  // An address with nothing after its host hides nothing and stays as it was written.
  return where.endsWith("/…") ? where : url;
});

function textOf(name: string, path: string, left: { bytes: number }): CheckedTextFile {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return { name, omitted: "unreadable" };
  }
  // A file whose text is not shown keeps its check too, so that the row can still say that this is the file that changed.
  const check = sha256Hex(bytes);
  if (bytes.byteLength > KEPT_TEXT_FILE_BYTES || bytes.byteLength > left.bytes) return { name, omitted: "too-large", check };
  if (bytes.includes(0)) return { name, omitted: "not-text", check };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { name, omitted: "not-text", check };
  }
  left.bytes -= bytes.byteLength;
  return { name, text: withoutAddressSecrets(text), check };
}

/** A file the hook starts, named as the person knows it: inside the hooks folder by its path there, elsewhere by its whole path. */
function dependencyName(path: string, folder: string): string {
  const inside = relative(folder, path);
  return inside !== "" && !inside.startsWith("..") && !inside.startsWith(sep) ? inside.split(sep).join("/") : homeAsTilde(path);
}

/**
 * The text of every file the hook's hash covers, with that hash. A `hooks.json` is hashed before and after its files are
 * read; when the two differ the files moved under the read, and nothing is returned rather than a text of no acceptance.
 */
function readCheckedHookText(hook: { path: string; fileName: string }, configBaseDir?: string): { sha256: string; files: CheckedTextFile[] } | undefined {
  const name = disabledHookOriginalName(hook.fileName) ?? hook.fileName;
  const left = { bytes: KEPT_TEXT_HOOK_BYTES };
  if (name !== HOOKS_CONFIG_FILENAME) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(hook.path);
    } catch {
      return undefined;
    }
    const file = textOf(name, hook.path, left);
    // The text is of the bytes that were hashed, or there is none.
    try {
      if (!readFileSync(hook.path).equals(bytes)) return undefined;
    } catch {
      return undefined;
    }
    return { sha256: sha256Hex(bytes), files: [file] };
  }
  const baseDir = configBaseDir ?? dirname(hook.path);
  const before = loadHookConfig(hook.path, baseDir);
  if (before.trustHash === null) return undefined;
  const started = [...new Set(before.entries.flatMap((entry) => entry.fileDependencies ?? []))].sort();
  const files = [textOf(name, hook.path, left), ...started.map((path) => textOf(dependencyName(path, baseDir), path, left))];
  return loadHookConfig(hook.path, baseDir).trustHash === before.trustHash ? { sha256: before.trustHash, files } : undefined;
}

const shown = ({ name, text, omitted }: CheckedTextFile): HookTextFile => ({ name, ...(text !== undefined ? { text } : {}), ...(omitted ? { omitted } : {}) });

/** The same for a screen: without the checks. */
export function readHookText(hook: { path: string; fileName: string }, configBaseDir?: string): { sha256: string; files: HookTextFile[] } | undefined {
  const text = readCheckedHookText(hook, configBaseDir);
  return text && { sha256: text.sha256, files: text.files.map(shown) };
}

function keptPath(lockfilePath: string, sourceId: string | undefined, fileName: string): string {
  return join(dirname(lockfilePath), ACCEPTED_TEXT_DIR, `${sha256Hex(`${sourceId ?? ""}\0${fileName}`).slice(0, 32)}.json`);
}

function drop(path: string): void {
  try {
    bindAveHomeFilesSync(path).unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("kept hook text not removed: %s", (error as Error).message);
  }
}

/**
 * Keeps and drops the texts of one source's hooks, for `changeHookList` to call under its lock, in the step that writes
 * the hash. A text is kept only when it is of the very content being accepted; otherwise an older text goes, so that no
 * text of another acceptance stays behind. Keeping never stops an acceptance.
 */
export function acceptedTextKeeper(lockfilePath: string, sourceId: string | undefined, configBaseDir?: string) {
  return {
    async keep(hook: { path: string; fileName: string; sha256: string }): Promise<void> {
      const path = keptPath(lockfilePath, sourceId, hook.fileName);
      try {
        const text = readCheckedHookText(hook, configBaseDir);
        if (text === undefined || text.sha256 !== hook.sha256) {
          drop(path);
          return;
        }
        bindAveHomeFilesSync(path).mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeAveHomeAuthorityFileAsync(path, JSON.stringify({ schemaVersion: 1, sha256: hook.sha256, files: text.files } satisfies KeptText), 0o600);
      } catch (error) {
        log.warn("hook text not kept for %s: %s", basename(hook.path), (error as Error).message);
        drop(path);
      }
    },
    drop(fileName: string): void {
      drop(keptPath(lockfilePath, sourceId, fileName));
    },
  };
}

function isTextFile(value: unknown): value is CheckedTextFile {
  if (typeof value !== "object" || value === null) return false;
  const file = value as Record<string, unknown>;
  return typeof file.name === "string" && (file.text === undefined || typeof file.text === "string") && (file.check === undefined || typeof file.check === "string")
    && (file.omitted === undefined || file.omitted === "too-large" || file.omitted === "not-text" || file.omitted === "unreadable");
}

/** The text kept for the acceptance with this hash; undefined for any other state of the kept file. */
function readCheckedAcceptedText(lockfilePath: string, sourceId: string | undefined, fileName: string, acceptedSha256: string): CheckedTextFile[] | undefined {
  try {
    const kept = JSON.parse(readFileSync(keptPath(lockfilePath, sourceId, fileName), "utf8")) as Partial<KeptText> | null;
    if (kept?.schemaVersion !== 1 || kept.sha256 !== acceptedSha256 || !Array.isArray(kept.files) || !kept.files.every(isTextFile)) return undefined;
    return kept.files;
  } catch {
    return undefined;
  }
}

export function readAcceptedText(lockfilePath: string, sourceId: string | undefined, fileName: string, acceptedSha256: string): HookTextFile[] | undefined {
  return readCheckedAcceptedText(lockfilePath, sourceId, fileName, acceptedSha256)?.map(shown);
}

/**
 * What changed in a hook since it was accepted, for its review row: each file's text then and now. Without a kept text
 * for that acceptance only the present text is given.
 */
export function hookChange(lockfilePath: string, sourceId: string | undefined, hook: { path: string; fileName: string }, acceptedSha256: string,
  configBaseDir?: string): HookChange | undefined {
  const now = readCheckedHookText(hook, configBaseDir);
  if (now === undefined) return undefined;
  const name = disabledHookOriginalName(hook.fileName) ?? hook.fileName;
  const kept = readCheckedAcceptedText(lockfilePath, sourceId, name, acceptedSha256);
  if (kept === undefined) {
    return { compared: false, files: now.files.map((file) => ({ name: file.name, ...(file.text !== undefined ? { after: file.text } : {}), ...(file.omitted ? { omitted: file.omitted } : {}) })) };
  }
  const before = new Map(kept.map((file) => [file.name, file]));
  const after = new Map(now.files.map((file) => [file.name, file]));
  const names = [...new Set([...kept.map((file) => file.name), ...now.files.map((file) => file.name)])];
  return {
    compared: true,
    files: names.map((fileName) => {
      const then = before.get(fileName), present = after.get(fileName);
      const omitted = present?.omitted ?? then?.omitted;
      return {
        name: fileName,
        ...(omitted === undefined && then?.text !== undefined ? { before: then.text } : {}),
        ...(omitted === undefined && present?.text !== undefined ? { after: present.text } : {}),
        ...(omitted ? { omitted } : {}),
        ...(omitted === undefined && then?.text !== undefined && then.text === present?.text && then.check !== undefined && present.check !== undefined
          && then.check !== present.check ? { hiddenChanged: true as const } : {}),
        ...(omitted !== undefined && then?.check !== present?.check ? { omittedChanged: true as const } : {}),
      };
    }),
  };
}

/** The refusal of a call that a changed hook judges. It names the first file that is not as it was accepted. */
export function changedHookRefusal(lockfilePath: string, sourceId: string | undefined, hook: { path: string; fileName: string }, acceptedSha256: string): string {
  const file = hookChange(lockfilePath, sourceId, hook, acceptedSha256)?.files.find((entry) =>
    entry.before !== entry.after || entry.hiddenChanged === true || entry.omittedChanged === true)?.name;
  return t("be_hooks.hookChanged", { name: hook.fileName, file: file ?? hook.fileName });
}
