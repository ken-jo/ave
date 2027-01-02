import { acceptedTextKeeper, hookChange, readHookText, type HookChange, type HookTextFile } from "./hook-accepted-text.js";
import { homeAsTilde } from "../shared/home-tilde.js";
import { addressForDisplay } from "../shared/git-marketplace.js";
import { isEntryMissing } from "../lib/entry-state.js";
import { bindAveHomeFilesSync } from "../shared/ave-home-authority.js";
import { join } from "node:path";
import {
  changeHookList,
  defaultDisabledDir,
  defaultHooksDir,
  defaultLockfilePath,
  disableHook,
  ensureHooksDirectory,
  hookMatcherError,
  HookListUnreadableError,
  readHookList,
  unreviewedHookFile,
  type DiscoveredHook,
  type HookDiff,
  type HookList,
} from "./hook-discovery.js";
import {
  HOOKS_CONFIG_FILENAME,
  defaultHooksConfigPath,
  loadHookConfig,
  lookAtHooks,
  missingHookProgram,
  type LoadedHookConfig,
} from "./hook-config-trust.js";
import type { HookConfigEntry } from "./hook-config.js";
import type { MissingHookProgram } from "./script-hook-types.js";
import type { ScriptHookManager } from "./script-hook-manager.js";
import { collectHookMatcherDiagnostics } from "./hook-matcher-diagnostics.js";
import { clearHookDisableCause, disabledHookOriginalName, writeHookDisableCause } from "./hook-disable-state.js";
import type { HookSourceKind } from "./hook-source-policy.js";
import { createHookTrustValidator } from "./hook-trust-validator.js";

export interface HookTrustCommandOptions {
  /** Put the text of new and changed hooks on the listed rows. Only the settings list asks for it. */
  showText?: boolean;
  sourceId?: string;
  hookSource?: HookSourceKind;
  expectedSha256?: string;
  hooksDir?: string;
  disabledDir?: string;
  lockfilePath?: string;
  manager?: ScriptHookManager;
}

export interface HookTrustRow {
  fileName: string;
  hookType: DiscoveredHook["hookType"];
  sha256: string;
  state: "trusted" | "new" | "changed" | "removed" | "unconfirmed" | "disabled" | "managed";
  sourceId?: string;
  hookSource?: HookSourceKind;
  hashState?: "new" | "changed" | "trusted";
  projectTrusted?: boolean;
  previousSha256?: string;
  // A changed hook: the text of its files when it was accepted and now, for the review to show what changed.
  change?: HookChange;
  // The accepted hook judged tool calls and its file changed: those calls are refused until the person confirms or disables it.
  refusesCalls?: true;
  // A hook that was never accepted: the text of its files, for the person to look at before answering.
  content?: HookTextFile[];
  // Config trust rows expose command/event/matcher summaries; script rows omit them.
  source?: "sh" | "config";
  entryCount?: number;
  entries?: Array<{ id?: string; event: HookConfigEntry["event"]; matcher?: string; command: string; missing?: MissingHookProgram }>;
  // A script hook has no entries; its program is the shell.
  missing?: MissingHookProgram;
  // Its file, or the folder that holds it, cannot be used: it can be disabled but not accepted.
  unusable?: true;
  // Not a hook: the list, or the folder of this source, which can only be set aside.
  aside?: "list" | "folder";
  // Load rejections shown by the existing hook list, including matcher reasons.
  errors?: string[];
}

export type HookTrustCommandResult =
  | {
      ok: true;
      verb: "list";
      active: HookTrustRow[];
      disabled: HookTrustRow[];
    }
  | {
      ok: true;
      verb: "accept";
      accepted: HookTrustRow;
      trusted: HookTrustRow[];
    }
  | {
      ok: true;
      verb: "disable";
      disabled: HookTrustRow;
      trusted: HookTrustRow[];
    }
  | {
      ok: true;
      verb: "reject";
      rejected: HookTrustRow;
      trusted: HookTrustRow[];
    }
  | { ok: false; error: string };

function hooksDir(opts: HookTrustCommandOptions): string {
  return opts.hooksDir ?? defaultHooksDir();
}

function disabledDir(opts: HookTrustCommandOptions): string {
  return opts.disabledDir ?? defaultDisabledDir();
}

function lockfilePath(opts: HookTrustCommandOptions): string {
  return opts.lockfilePath ?? defaultLockfilePath();
}

function validateHookName(fileName: string): string | null {
  // Stored copies retain a recognized hook name; path separators are refused.
  if (disabledHookOriginalName(fileName)) return null;
  return "hook name must identify pre-*.sh, post-*.sh, perm-*.sh, or hooks.json (or a stored copy) without path separators";
}

function rowFromDiff(diff: HookDiff): HookTrustRow {
  return {
    // The person reads why it waits: its file changed, not the list.
    ...rowFromHook(diff.hook, diff.judged ? "changed" : diff.state),
    ...(diff.previousSha256 ? { previousSha256: diff.previousSha256 } : {}),
    ...(diff.unusable ? { unusable: true as const } : {}),
    ...(diff.judged && diff.judged.length > 0 ? { refusesCalls: true as const } : {}),
  };
}

function rowFromHook(hook: DiscoveredHook, state: HookTrustRow["state"]): HookTrustRow {
  const invalid = hookMatcherError(hook.matcher);
  return {
    fileName: hook.fileName,
    hookType: hook.hookType,
    sha256: hook.sha256,
    state,
    ...(invalid === undefined ? {} : {
      errors: [`Matcher ${JSON.stringify(hook.matcher)} is not a valid regular expression (${invalid}) — hook not loaded`],
    }),
  };
}

function withConfigSummary(row: HookTrustRow, { entries, unanchored = [], errors }: LoadedHookConfig): HookTrustRow {
  const runnable = entries.filter((entry) => entry.matcherError === undefined);
  return {
    ...row,
    source: "config",
    entryCount: runnable.length,
    ...(errors.length ? { errors } : {}),
    entries: [...runnable, ...unanchored].map(hookEntrySummary),
  };
}

/** A script that is gone is no missing program: its row says that it is removed. */
function withScriptProgram(row: HookTrustRow, hook: DiscoveredHook): HookTrustRow {
  const missing = row.state === "removed" ? undefined : missingHookProgram({ event: hook.hookType, command: [hook.path] });
  return missing ? { ...row, missing } : row;
}

export function hookEntrySummary(entry: HookConfigEntry): NonNullable<HookTrustRow["entries"]>[number] {
  const missing = missingHookProgram(entry);
  return {
    id: entry.id,
    event: entry.event,
    ...(entry.matcher !== undefined ? { matcher: entry.matcher } : {}),
    command: hookDefinitionSummary(entry),
    ...(missing ? { missing: { ...missing, program: homeAsTilde(missing.program) } } : {}),
  };
}

function hookDefinitionSummary(entry: HookConfigEntry): string {
  // The bound command holds whole paths; a path in the person's home reads from `~/`.
  if (!entry.http) return entry.command.map(homeAsTilde).join(" ");
  // Where it goes; the rest of the address can be a credential and is not shown, as a value or as a hash of it.
  return `${entry.http.method} ${addressForDisplay(entry.http.url)}`;
}

function configPath(opts: HookTrustCommandOptions): string {
  return defaultHooksConfigPath(hooksDir(opts));
}

// Show both active and disabled config copies when both exist.
function look(opts: HookTrustCommandOptions, list: HookList = readHookList(lockfilePath(opts))) {
  return lookAtHooks({ hooksDir: hooksDir(opts), disabledDir: disabledDir(opts), sourceId: opts.sourceId }, list);
}

type Refusal = { ok: false; error: string };

// Every review answers on what is there under the lock, so that two answers at once are both kept.
async function review(
  opts: HookTrustCommandOptions,
  decide: (now: ReturnType<typeof look>) => readonly DiscoveredHook[] | Refusal,
): Promise<Refusal | { trusted: HookTrustRow[] }> {
  let refusal: Refusal | undefined;
  try {
    await changeHookList(lockfilePath(opts), opts.sourceId, (lockfile) => {
      const answer = decide(look(opts, { lockfile }));
      if (!("ok" in answer)) return { accept: answer, gone: look(opts, { lockfile }).gone };
      refusal = answer;
      return undefined;
    }, acceptedTextKeeper(lockfilePath(opts), opts.sourceId, hooksDir(opts)));
  } catch (error) {
    if (!(error instanceof HookListUnreadableError)) throw error;
    return { ok: false, error: error.message };
  }
  return refusal ?? { trusted: refreshTrusted(opts) };
}

// Rebuild the runtime registry: trusted `.sh` hooks + trusted `hooks.json` config entries (the latter only when the config trust unit is trusted).
function refreshTrusted(opts: HookTrustCommandOptions): HookTrustRow[] {
  const trusted = look(opts).diff.filter((entry) => entry.state === "trusted").map((entry) => entry.hook);
  refreshManagerRegistry(trusted, opts);
  return trusted.map((hook) => rowFromHook(hook, "trusted"));
}

// Only trusted script and config entries reach the runtime; untrusted config contributes no commands.
function refreshManagerRegistry(trusted: DiscoveredHook[], opts: HookTrustCommandOptions): void {
  if (!opts.manager) return;
  const shHooks = trusted.filter((h) => h.fileName !== HOOKS_CONFIG_FILENAME);
  const configTrusted = trusted.some((h) => h.fileName === HOOKS_CONFIG_FILENAME);
  const configEntries = configTrusted ? loadHookConfig(configPath(opts)).entries : [];
  const validator = (fileName: string, expectedSha256: string) => createHookTrustValidator({ hooksDir: hooksDir(opts),
    disabledDir: disabledDir(opts),
    fileName, expectedSha256, lockfilePath: lockfilePath(opts), sourceId: opts.sourceId });
  const configHash = trusted.find((hook) => hook.fileName === HOOKS_CONFIG_FILENAME)?.sha256 ?? "";
  const unreviewedFile = unreviewedHookFile(hooksDir(opts), [...trusted.map((hook) => hook.path), ...configEntries.flatMap((entry) => entry.fileDependencies ?? [])]);
  opts.manager.setTrustedSourceRegistry(opts.sourceId ?? "user",
    shHooks.map((hook) => ({ ...hook, hookSource: opts.hookSource ?? "user", unreviewedFile, validateTrust: validator(hook.fileName, hook.sha256) })),
    configEntries.map((entry) => ({ ...entry, hookSource: opts.hookSource ?? "user", unreviewedFile, validateTrust: validator(HOOKS_CONFIG_FILENAME, configHash) })));
  opts.manager.setMatcherGuards(collectHookMatcherDiagnostics(hooksDir(opts), disabledDir(opts)).guards);
}

export function listHookTrustState(
  opts: HookTrustCommandOptions = {},
): Extract<HookTrustCommandResult, { verb: "list" }> {
  ensureHooksDirectory(hooksDir(opts));
  const list = readHookList(lockfilePath(opts));
  const { lockfile } = list;
  const { stored: { hooks: disabled }, diff } = look(opts, list);
  const activeConfig = loadHookConfig(configPath(opts));
  return {
    ok: true,
    verb: "list",
    active: diff.filter((entry) => entry.state !== "removed" || !disabled.some((hook) => disabledHookOriginalName(hook.fileName) === entry.hook.fileName)).map((d) => {
      const row = d.hook.fileName === HOOKS_CONFIG_FILENAME
        ? withConfigSummary(rowFromDiff(d), activeConfig)
        : withScriptProgram(rowFromDiff(d), d.hook);
      // The text of hook files is for the settings list alone; the chat command's rows carry none of it.
      if (!opts.showText) return row;
      const change = (d.state === "changed" || d.judged !== undefined) && d.previousSha256 && !d.unusable
        ? hookChange(lockfilePath(opts), opts.sourceId, d.hook, d.previousSha256, hooksDir(opts)) : undefined;
      if (change) return { ...row, change };
      // What is asked about without an earlier acceptance to compare with shows what it is.
      const content = !d.unusable && !d.previousSha256 && (d.state === "new" || d.state === "unconfirmed") ? readHookText(d.hook, hooksDir(opts))?.files : undefined;
      return content ? { ...row, content } : row;
    }),
    disabled: disabled.map((hook) => {
      const config = disabledHookOriginalName(hook.fileName) === HOOKS_CONFIG_FILENAME ? loadHookConfig(hook.path, hooksDir(opts)) : undefined;
      const row = config
        ? withConfigSummary(rowFromHook(hook, "disabled"), config)
        : withScriptProgram(rowFromHook(hook, "disabled"), hook);
      const previous = lockfile?.hooks.find((entry) => entry.sourceId === opts.sourceId && entry.fileName === disabledHookOriginalName(hook.fileName));
      row.hashState = previous ? previous.sha256 === hook.sha256 ? "trusted" : "changed" : "new";
      if (previous && previous.sha256 !== hook.sha256) {
        row.previousSha256 = previous.sha256;
        const change = opts.showText ? hookChange(lockfilePath(opts), opts.sourceId, hook, previous.sha256, hooksDir(opts)) : undefined;
        if (change) row.change = change;
      } else if (!previous && opts.showText) {
        const content = readHookText(hook, hooksDir(opts))?.files;
        if (content) row.content = content;
      }
      return row;
    }),
  };
}

export async function acceptHookTrust(
  fileName: string,
  opts: HookTrustCommandOptions = {},
): Promise<HookTrustCommandResult> {
  const invalid = validateHookName(fileName);
  if (invalid) return { ok: false, error: invalid };

  const stale: Refusal = { ok: false, error: "hook-review-stale" };
  const broken: Refusal = { ok: false, error: "Hook configuration has errors; fix it before trusting" };
  const restoredName = disabledHookOriginalName(fileName) ?? fileName;
  let accepted: DiscoveredHook | undefined;
  const result = await review(opts, ({ found, stored }) => {
    const active = found.hooks.find((hook) => hook.fileName === fileName);
    const reviewed = active ?? stored.hooks.find((hook) => hook.fileName === fileName);
    if (opts.expectedSha256 !== undefined && reviewed?.sha256 !== opts.expectedSha256) return stale;
    if (!reviewed) return { ok: false, error: `hook not found: ${fileName}` };
    if (restoredName === HOOKS_CONFIG_FILENAME && loadHookConfig(reviewed.path, hooksDir(opts)).errors.length > 0) return broken;
    accepted = reviewed;
    if (active) return [active];
    const destination = join(hooksDir(opts), restoredName);
    if (!isEntryMissing(destination)) return { ok: false, error: `active hook already exists: ${fileName}` };
    bindAveHomeFilesSync(destination).rename(reviewed.path, destination);
    clearHookDisableCause(reviewed.path);
    accepted = look(opts).found.hooks.find((hook) => hook.fileName === restoredName);
    if (!accepted) return { ok: false, error: `hook not found after restore: ${fileName}` };
    return accepted.sha256 === reviewed.sha256 ? [accepted] : stale;
  });
  if ("ok" in result) return result;
  if (!accepted) return stale;
  return { ok: true, verb: "accept", accepted: rowFromHook(accepted, "trusted"), trusted: result.trusted };
}

export async function disableHookTrust(
  fileName: string,
  opts: HookTrustCommandOptions = {},
): Promise<HookTrustCommandResult> {
  const invalid = validateHookName(fileName);
  if (invalid) return { ok: false, error: invalid };

  const { stored, diff } = look(opts);
  // By name: a hook whose file cannot be read is disabled like any other.
  const active = diff.find((entry) => entry.hook.fileName === fileName && entry.state !== "removed")?.hook;
  const reviewed = active ?? stored.hooks.find((hook) => hook.fileName === fileName);
  if (opts.expectedSha256 !== undefined && reviewed?.sha256 !== opts.expectedSha256) return { ok: false, error: "hook-review-stale" };
  if (!reviewed) return { ok: false, error: `hook not found: ${fileName}` };
  if (active) await disableHook(active, disabledDir(opts), "user");
  else await writeHookDisableCause(reviewed.path, "user");
  // Disabling needs no entry in the list, so a list that cannot be read does not keep the hook on.
  const result = await review(opts, () => []);
  return { ok: true, verb: "disable", disabled: rowFromHook(reviewed, "disabled"), trusted: "ok" in result ? refreshTrusted(opts) : result.trusted };
}

// Reject unlinks only disabled hooks; active hooks must be disabled first to avoid accidental deletion and record trust removal separately from expunging. Refresh the trusted snapshot after rejection.
export async function rejectHookTrust(
  fileName: string,
  opts: HookTrustCommandOptions = {},
): Promise<HookTrustCommandResult> {
  const invalid = validateHookName(fileName);
  if (invalid) return { ok: false, error: invalid };

  let rejected: DiscoveredHook | undefined;
  const result = await review(opts, ({ stored, diff }) => {
    if (diff.some((entry) => entry.hook.fileName === fileName && entry.state !== "removed")) {
      return { ok: false, error: `hook '${fileName}' is currently active — disable it first, then reject` };
    }
    rejected = stored.hooks.find((hook) => hook.fileName === fileName);
    if (!rejected) return { ok: false, error: `hook not found: ${fileName}` };
    bindAveHomeFilesSync(rejected.path).unlink(rejected.path);
    clearHookDisableCause(rejected.path);
    return [];
  });
  if ("ok" in result) return result;
  if (!rejected) return { ok: false, error: `hook not found: ${fileName}` };
  return { ok: true, verb: "reject", rejected: rowFromHook(rejected, "disabled"), trusted: result.trusted };
}
