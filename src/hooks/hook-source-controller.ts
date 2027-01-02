import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isEntryMissing, readEntryState } from "../lib/entry-state.js";
import { bindAveHomeAuthority, bindAveHomeFilesSync, replaceAveHomeAuthorityFileIfAsync, withAveHomeAuthorityLock } from "../shared/ave-home-authority.js";
import { basename, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { t } from "../i18n/index.js";
import { asidePath, defaultLockfilePath, disableHook, isOlderThan, isSameHooksDir, readHookList, readHookListForChange, readLockfile, reportProjectHooksOff, reportUnconfirmedHooks, setHookListAside, UNREAD_HOOK_SHA256, type DiscoveredHook, unreviewedHookFile } from "./hook-discovery.js";
import { HOOKS_CONFIG_FILENAME, lookAtActiveHooks } from "./hook-config-trust.js";
import { refusingEntries, type HookConfigEntry } from "./hook-config.js";
import { acceptHookTrust, disableHookTrust, hookEntrySummary, listHookTrustState, type HookTrustCommandOptions, type HookTrustCommandResult, type HookTrustRow } from "./hook-trust-commands.js";
import { buildHookRegistry } from "./hook-registry.js";
import { BLOCKING_HOOK_EVENTS, type HookEvent } from "./script-hook-types.js";
import type { ScriptHookManager } from "./script-hook-manager.js";
import type { HookRuntimePolicy, HookSourceKind } from "./hook-source-policy.js";
import type { HookTrustReviewRequest } from "../shared/hook-trust-review.js";
import { createLogger } from "../lib/logger.js";
import { changedHookRefusal } from "./hook-accepted-text.js";
import { createHookTrustValidator } from "./hook-trust-validator.js";
import { isHostWorkspaceConsumable } from "../shared/host-workspace-gate.js";

export interface HookSourceLocation {
  id: string;
  kind: Exclude<HookSourceKind, "managed">;
  hooksDir: string;
  disabledDir: string;
  projectRoot?: string;
}

interface SourceController {
  sources: Map<string, HookSourceLocation>;
  policy: HookRuntimePolicy;
  lockfilePath: string;
  // What each source gave the manager last.
  signatures: Map<string, string>;
}

const log = createLogger("hook-source-controller");
const controllers = new WeakMap<ScriptHookManager, SourceController>();

function optionsFor(source: HookSourceLocation, controller: SourceController): HookTrustCommandOptions {
  return { hooksDir: source.hooksDir, disabledDir: source.disabledDir, lockfilePath: controller.lockfilePath,
    ...(source.id === "user" ? {} : { sourceId: source.id }), hookSource: source.kind };
}

function isUserHooksDir(hooksDir: string, controller: SourceController): boolean {
  const user = controller.sources.get("user")?.hooksDir;
  return user !== undefined && isSameHooksDir(hooksDir, user);
}

// Every project hook read starts here: a project whose protected names are unresolved after a sandboxed run has no hook source.
// The folder above the Ave home is no project for hooks: its `.ave/hooks` is the person's own folder, loaded and reviewed as that.
function projectLocation(root: string, controller: SourceController): HookSourceLocation | undefined {
  let canonical: string;
  try { canonical = realpathSync(root); } catch { return undefined; }
  if (!isHostWorkspaceConsumable(canonical)) return undefined;
  const hooksDir = join(canonical, ".ave", "hooks");
  if (isUserHooksDir(hooksDir, controller)) return undefined;
  return { id: `project:${canonical}`, kind: "project", projectRoot: canonical, hooksDir, disabledDir: join(hooksDir, ".disabled") };
}

function isProjectTrusted(source: HookSourceLocation, controller: SourceController): boolean {
  return source.projectRoot !== undefined && (readLockfile(controller.lockfilePath)?.trustedProjects ?? []).includes(source.projectRoot);
}

/** The person's switch for all hooks, from the last hooks.json they confirmed: what stands in the file now may be somebody else's. */
function userHooksDisabled(controller: SourceController): boolean {
  const source = controller.sources.get("user");
  if (!source || isEntryMissing(join(source.hooksDir, HOOKS_CONFIG_FILENAME))) return false;
  const confirmed = readHookList(controller.lockfilePath).lockfile?.hooks.find((entry) => entry.sourceId === undefined && entry.fileName === HOOKS_CONFIG_FILENAME);
  return confirmed?.disablesAll === true;
}

function trustedSource(source: HookSourceLocation, controller: SourceController): { shHooks: DiscoveredHook[]; configEntries: HookConfigEntry[]; signature: string } {
  const list = readHookList(controller.lockfilePath);
  const { lockfile, lost } = list;
  const projectTrusted = source.kind !== "project" || source.projectRoot !== undefined && (lockfile?.trustedProjects ?? []).includes(source.projectRoot);
  const untrusted = { shHooks: [], configEntries: [], signature: "untrusted" };
  if (source.kind === "project" && !isHostWorkspaceConsumable(source.projectRoot ?? source.hooksDir)) return untrusted;
  const { found, diff, folderHeld } = lookAtActiveHooks({ ...source, sourceId: source.id === "user" ? undefined : source.id }, list);
  // A lost list also held the trusted projects, so until the person answers a project may have been one. After that its hooks are off.
  if (!projectTrusted && lost === undefined) {
    const mayHaveRun = found.hooks.find((hook) => isOlderThan(hook.path, lockfile?.lostAt));
    if (mayHaveRun) reportProjectHooksOff(source.projectRoot ?? source.hooksDir, mayHaveRun.fileName);
    return untrusted;
  }
  const unconfirmed = diff.filter((entry) => entry.state === "unconfirmed").map(({ hook, unusable, judged, previousSha256 }) => ({ hook, unusable, judged,
    text: judged ? changedHookRefusal(controller.lockfilePath, source.id === "user" ? undefined : source.id, hook, previousSha256 ?? "") : t(unusable ? "be_hooks.hookUnreadable" : lost === "unreadable" ? "be_hooks.listUnreadable" : "be_hooks.listDamaged", { name: hook.fileName }) }));
  // The events and matchers of something that cannot be read are not known, so it may judge every call and every prompt.
  const everyCall = (name: string, text: string): HookConfigEntry[] => refusingEntries(name, text, source.kind, BLOCKING_HOOK_EVENTS.map((event) => ({ event })));
  const scriptGuards: DiscoveredHook[] = unconfirmed.filter(({ hook, judged }) => !judged && hook.fileName !== HOOKS_CONFIG_FILENAME)
    .map(({ hook, text }) => ({ ...hook, hookSource: source.kind, sourceId: source.id, unconfirmed: text }));
  const configGuards: HookConfigEntry[] = [
    ...unconfirmed.flatMap(({ hook, text, judged }) => refusingEntries(hook.fileName, text, source.kind, judged ?? [])),
    ...unconfirmed.filter(({ hook, judged }) => !judged && hook.fileName === HOOKS_CONFIG_FILENAME).flatMap(({ hook, unusable, text }) => unusable ? everyCall(hook.fileName, text)
      : found.config.entries.map((entry) => ({ ...entry, hookSource: source.kind, unconfirmed: text }))),
    ...(folderHeld && unconfirmed.length === 0 ? everyCall(basename(source.hooksDir), t("be_hooks.folderUnreadable")) : []),
  ];
  const first = scriptGuards[0]?.fileName ?? configGuards[0]?.command[0];
  const blocking = [...scriptGuards.map((hook): HookEvent => hook.hookType), ...configGuards.map((entry) => entry.event)]
    .some((event) => (BLOCKING_HOOK_EVENTS as readonly HookEvent[]).includes(event));
  // All hooks stay off, and the person hears that their new hooks.json does not count yet.
  const switchWaits = source.id === "user" && userHooksDisabled(controller) ? unconfirmed.find(({ hook, judged }) => judged && hook.fileName === HOOKS_CONFIG_FILENAME) : undefined;
  reportUnconfirmedHooks(controller.lockfilePath, source.id, controller.policy.allowManagedHooksOnly ? undefined
    : switchWaits ? { fileName: HOOKS_CONFIG_FILENAME, blocking: false }
    : first === undefined || userHooksDisabled(controller) ? undefined : { fileName: first, blocking });
  const guardSignature = [unconfirmed.map(({ hook, text }) => [hook.fileName, hook.sha256, text]), folderHeld];
  if (!projectTrusted) return { shHooks: scriptGuards, configEntries: configGuards, signature: JSON.stringify(["untrusted", guardSignature]) };
  for (const entry of diff) {
    if (entry.state !== "new" && entry.state !== "changed") continue;
    // The move happens synchronously. The untrusted hook stays excluded even if recording its cause fails.
    void disableHook(entry.hook, source.disabledDir, "system-quarantine").catch(() => undefined);
  }
  const trusted = diff.filter((entry) => entry.state === "trusted").map((entry) => entry.hook);
  const validator = (fileName: string, expectedSha256: string) => createHookTrustValidator({
    hooksDir: source.hooksDir, disabledDir: source.disabledDir, fileName, expectedSha256, lockfilePath: controller.lockfilePath,
    ...(source.id === "user" ? {} : { sourceId: source.id }),
    ...(source.projectRoot ? { projectRoot: source.projectRoot } : {}),
  });
  const configTrusted = found.config.errors.length === 0 && trusted.some((hook) => hook.fileName === HOOKS_CONFIG_FILENAME);
  const unreviewedFile = unreviewedHookFile(source.hooksDir, [...trusted.map((hook) => hook.path), ...(configTrusted ? found.config.entries.flatMap((entry) => entry.fileDependencies ?? []) : [])]);
  return { shHooks: [...trusted.filter((hook) => hook.fileName !== HOOKS_CONFIG_FILENAME)
    .map((hook) => ({ ...hook, hookSource: source.kind, sourceId: source.id, unreviewedFile, ...validator(hook.fileName, hook.sha256) })), ...scriptGuards],
    configEntries: [...(configTrusted
      ? found.config.entries.map((entry) => ({ ...entry, hookSource: source.kind, unreviewedFile,
        ...validator(HOOKS_CONFIG_FILENAME, found.config.trustHash ?? "") })) : []), ...configGuards],
    signature: JSON.stringify([trusted.map((hook) => [hook.fileName, hook.sha256]), guardSignature]),
  };
}

/** What cannot be used and is no hook of its own: the list, and the folder of a source. Only the person sets it aside. */
function asideRows(source: HookSourceLocation, controller: SourceController): HookTrustRow[] {
  const list = readHookList(controller.lockfilePath);
  const unreadableList = source.id === "user" && readEntryState(controller.lockfilePath, (path) => readFileSync(path)).state === "unusable";
  const { folderHeld } = lookAtActiveHooks({ ...source, sourceId: source.id === "user" ? undefined : source.id }, list);
  return [
    ...(folderHeld ? [{ fileName: basename(source.hooksDir), aside: "folder" as const }] : []),
    // A list inside a folder that cannot be used goes with the folder.
    ...(unreadableList && !(folderHeld && dirname(controller.lockfilePath) === source.hooksDir) ? [{ fileName: basename(controller.lockfilePath), aside: "list" as const }] : []),
  ].map((row) => ({ ...row, hookType: "pre", sha256: UNREAD_HOOK_SHA256, state: "unconfirmed", sourceId: source.id, hookSource: source.kind }));
}

export function registerHookSourceController(manager: ScriptHookManager, policy: HookRuntimePolicy,
  sources: HookSourceLocation[], lockfilePath = defaultLockfilePath()): { userHooksOff: boolean } {
  const controller: SourceController = { sources: new Map(sources.map((source) => [source.id, source])), policy, lockfilePath, signatures: new Map() };
  controllers.set(manager, controller);
  const { signatures } = controller;
  const refresh = () => {
    const disabled = userHooksDisabled(controller);
    for (const source of controller.sources.values()) {
      if (source.kind === "project") continue;
      const loaded = trustedSource(source, controller);
      if (signatures.get(source.id) === loaded.signature) continue;
      if (loaded.shHooks.length > 0 || loaded.configEntries.length > 0) bindAveHomeAuthority(controller.lockfilePath)();
      signatures.set(source.id, loaded.signature);
      manager.setTrustedSourceRegistry(source.id, loaded.shHooks, loaded.configEntries);
    }
    manager.setHookPolicy({ allowManagedHooksOnly: policy.allowManagedHooksOnly, disableAllHooks: disabled });
  };
  manager.setSourceRegistryRefresher(refresh);
  manager.setProjectHookResolver(async (cwd) => {
    let root = resolve(cwd);
    for (;;) {
      const hooksDir = join(root, ".ave", "hooks");
      if (!isEntryMissing(hooksDir) && !isUserHooksDir(hooksDir, controller)) {
        const source = projectLocation(root, controller);
        if (!source) return [];
        controller.sources.set(source.id, source);
        const loaded = trustedSource(source, controller);
        if (loaded.shHooks.length > 0 || loaded.configEntries.length > 0) bindAveHomeAuthority(controller.lockfilePath)();
        const registry = buildHookRegistry(loaded.shHooks, loaded.configEntries);
        if (registry.length > 0 || existsSync(hooksDir)) return registry;
      }
      if (existsSync(join(root, ".git"))) return [];
      const parent = dirname(root);
      if (parent === root) return [];
      root = parent;
    }
  });
  // The person hears at the start, and not first with a refused call, that hooks wait for an answer.
  try { refresh(); } catch (error) { log.warn("hook sources not loaded at the start, the next call loads them: %s", (error as Error).message); }
  return { userHooksOff: policy.allowManagedHooksOnly || userHooksDisabled(controller) };
}

export function listRuntimeHookTrustState(manager: ScriptHookManager, projectRoot?: string): Extract<HookTrustCommandResult, { verb: "list" }> {
  const controller = controllers.get(manager);
  if (!controller) return listHookTrustState({ showText: true });
  if (projectRoot) {
    const source = projectLocation(projectRoot, controller);
    if (source) controller.sources.set(source.id, source);
  }
  const active: HookTrustRow[] = [];
  const disabled: HookTrustRow[] = [];
  const currentProject = projectRoot ? projectLocation(projectRoot, controller) : undefined;
  for (const source of controller.sources.values()) {
    if (source.kind === "project" && source.id !== currentProject?.id) continue;
    if (source.kind !== "user" && isEntryMissing(source.hooksDir) && !existsSync(source.disabledDir)) continue;
    const listed = listHookTrustState({ ...optionsFor(source, controller), showText: true });
    // Without trust in its project a hook refuses nothing once the list can be read: it waits like a new one.
    const off = source.kind === "project" && !isProjectTrusted(source, controller) && readHookList(controller.lockfilePath).lost === undefined;
    const decorate = (row: HookTrustRow): HookTrustRow => ({ ...row, ...(off && row.state === "unconfirmed" ? { state: "new" as const } : {}), sourceId: source.id, hookSource: source.kind,
      ...(row.state === "trusted" || row.state === "new" || row.state === "changed" ? { hashState: row.state } : {}),
      ...(source.kind === "project" ? { projectTrusted: isProjectTrusted(source, controller) } : {}) });
    active.push(...asideRows(source, controller), ...listed.active.map(decorate));
    disabled.push(...listed.disabled.map(decorate));
  }
  for (const entry of controller.policy.managedHooks) {
    active.push({ fileName: entry.id, hookType: entry.event === "post" || entry.event === "perm" ? entry.event : "pre",
      sha256: entry.reviewedHash ?? createHash("sha256").update(JSON.stringify(entry)).digest("hex"), state: "managed", hashState: "trusted",
      sourceId: "managed", hookSource: "managed", source: "config", entryCount: 1,
      entries: [hookEntrySummary(entry)] });
  }
  return { ok: true, verb: "list", active, disabled };
}

export async function reviewRuntimeHookTrust(manager: ScriptHookManager, request: {
  sourceId: string; fileName: string; expectedSha256: string; action: HookTrustReviewRequest["action"];
}, currentProjectRoot?: string): Promise<HookTrustCommandResult> {
  const controller = controllers.get(manager);
  if (request.sourceId === "managed") return { ok: false, error: "managed-hook-policy" };
  if (!controller) {
    if (request.sourceId !== "user" || request.action === "trust-project" || request.action === "set-aside") return { ok: false, error: "hook-review-failed" };
    const opts = { manager, expectedSha256: request.expectedSha256 };
    return request.action === "accept" ? acceptHookTrust(request.fileName, opts) : disableHookTrust(request.fileName, opts);
  }
  const source = controller.sources.get(request.sourceId);
  if (!source || controller.policy.allowManagedHooksOnly) return { ok: false, error: "managed-hook-policy" };
  if (source.kind === "project" && (!currentProjectRoot || projectLocation(currentProjectRoot, controller)?.id !== source.id)) {
    return { ok: false, error: "hook-review-stale" };
  }
  if (request.action === "set-aside") {
    if (!asideRows(source, controller).some((row) => row.fileName === request.fileName)) return { ok: false, error: "hook-review-stale" };
    if (request.fileName === basename(controller.lockfilePath)) await setHookListAside(controller.lockfilePath);
    else bindAveHomeFilesSync(source.hooksDir).rename(source.hooksDir, asidePath(source.hooksDir));
    return listRuntimeHookTrustState(manager, currentProjectRoot);
  }
  const opts = optionsFor(source, controller);
  if (request.action === "trust-project") {
    if (source.kind !== "project" || !source.projectRoot) return { ok: false, error: "hook-review-failed" };
    const projectRoot = source.projectRoot;
    const stillReviewed = () => {
      if (controllers.get(manager) !== controller || controller.sources.get(request.sourceId) !== source
        || controller.policy.allowManagedHooksOnly || !currentProjectRoot || projectLocation(currentProjectRoot, controller)?.id !== source.id) return false;
      const listed = listHookTrustState(opts);
      const row = [...listed.active, ...listed.disabled].find((entry) => entry.fileName === request.fileName);
      return row !== undefined && row.sha256 === request.expectedSha256;
    };
    if (!stillReviewed()) return { ok: false, error: "hook-review-stale" };
    const written = await withAveHomeAuthorityLock(controller.lockfilePath, async () => {
      const lockfile = await readHookListForChange(controller.lockfilePath);
      lockfile.trustedProjects = [...new Set([...(lockfile.trustedProjects ?? []), projectRoot])];
      const replaced = await replaceAveHomeAuthorityFileIfAsync(controller.lockfilePath, JSON.stringify(lockfile, null, 2), stillReviewed);
      if (replaced) readHookList(controller.lockfilePath);
      return replaced;
    }, { createTarget: false });
    if (!written) return { ok: false, error: "hook-review-stale" };
    return listRuntimeHookTrustState(manager, currentProjectRoot);
  }
  // Disabling only narrows, and it must end an unconfirmed hook's refusals without trusting its project.
  if (source.kind === "project" && request.action !== "disable" && !isProjectTrusted(source, controller)) return { ok: false, error: "hook-project-untrusted" };
  const reviewOptions = { ...opts, expectedSha256: request.expectedSha256,
    ...(source.kind === "project" ? {} : { manager }) };
  const result = await (request.action === "accept" ? acceptHookTrust(request.fileName, reviewOptions) : disableHookTrust(request.fileName, reviewOptions));
  // The review gave the manager the trusted hooks only; the next call adds again what still waits for an answer.
  controller.signatures.clear();
  return result;
}
