// Config bytes and referenced script hashes form one trust unit; edits re-quarantine it. Commands enter the registry only after explicit trust (docs/architecture/hook-runtime-expansion-design.md).
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep, resolve as pathResolve } from "node:path";
import { isEntryMissing, readEntryState } from "../lib/entry-state.js";
import { createLogger } from "../lib/logger.js";
import {
  parseHookConfig,
  type HookConfigEntry,
} from "./hook-config.js";
import { defaultHooksDir, diffAgainstLockfile, discoverHooks, readHooksFolder, type DiscoveredHook, type HookDiff, type HookList, type UnusableHooks } from "./hook-discovery.js";
import { BLOCKING_HOOK_EVENTS, hookShellName, isLoneShellScript, judgedCalls, type HookEvent, type MissingHookProgram } from "./script-hook-types.js";
import { isRecord } from "../shared/is-record.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { withLocalityDecision } from "../shared/local-path-io.js";
import { expandLeadingTilde } from "../shared/home-tilde.js";
import { findHostProgram } from "../shared/host-program-path.js";
import { resolveShell, ShellMismatchError } from "../lib/shell-resolver.js";
import { buildSafeChildEnv } from "../tools/safe-env.js";
import { disabledHookOriginalName } from "./hook-disable-state.js";
import { admitWindowsLookupPaths, windowsObligationsApply } from "../permissions/admitted-obligation.js";
import { isResolvedPathWithin } from "../plugins/plugin-storage-containment.js";

const log = createLogger("hook-config-trust");

// The config uses the script trust workflow but admits only this exact non-script filename.
export const HOOKS_CONFIG_FILENAME = "hooks.json";

export function defaultHooksConfigPath(dir: string = defaultHooksDir()): string {
  return pathResolve(dir, HOOKS_CONFIG_FILENAME);
}

// Disabled review includes every stored copy; active discovery keeps exact names.
export function discoverHookTrustFiles(dir: string, includeDisabledCopies = false, configBaseDir = dir): {
  scripts: DiscoveredHook[];
  config: LoadedHookConfig;
  configs: LoadedHookConfig[];
  hooks: DiscoveredHook[];
  unusable: UnusableHooks;
} {
  const unusable: UnusableHooks = { folder: false, names: new Set() };
  const scripts = discoverHooks(dir, includeDisabledCopies, unusable);
  const config = loadHookConfig(defaultHooksConfigPath(dir), configBaseDir);
  const folder = readHooksFolder(dir);
  const configs = !includeDisabledCopies ? [config] : folder.state !== "good" ? []
    : folder.value.filter((name) => disabledHookOriginalName(name) === HOOKS_CONFIG_FILENAME).map((name) => loadHookConfig(join(dir, name), configBaseDir));
  const synthetic = configs.flatMap((loaded) => {
    const hook = syntheticConfigHook(loaded);
    return hook ? [{ ...hook, fileName: basename(loaded.path) }] : [];
  });
  // In a folder that cannot be used the folder says it, and whether it holds a hooks.json is not known.
  for (const loaded of configs) if (loaded.unusable && !unusable.folder) unusable.names.add(basename(loaded.path));
  return { scripts, config, configs, hooks: [...scripts, ...synthetic], unusable };
}

interface HookPlace { hooksDir: string; disabledDir: string; sourceId?: string }

/** The active hooks of one source against the list. */
export function lookAtActiveHooks({ hooksDir, sourceId }: HookPlace, { lockfile, lost }: HookList): {
  found: ReturnType<typeof discoverHookTrustFiles>;
  diff: HookDiff[];
  // The hooks folder cannot be used, and hooks were or may have been accepted in it.
  folderHeld: boolean;
} {
  const found = discoverHookTrustFiles(hooksDir);
  const diff = diffAgainstLockfile(found.hooks, lockfile, sourceId, { listLost: lost !== undefined, dir: hooksDir, unusable: found.unusable });
  return { found, diff, folderHeld: found.unusable.folder && (lost !== undefined || diff.some((entry) => entry.unusable)) };
}

/** The same with the disabled copies. */
export function lookAtHooks(place: HookPlace, list: HookList): ReturnType<typeof lookAtActiveHooks> & {
  stored: ReturnType<typeof discoverHookTrustFiles>;
  // Entries whose file is neither active nor stored. Only these may leave the list without the person.
  gone: ReadonlySet<string>;
} {
  const active = lookAtActiveHooks(place, list);
  const stored = discoverHookTrustFiles(place.disabledDir, true, place.hooksDir);
  const storedNames = new Set([...stored.hooks.map((hook) => hook.fileName), ...stored.unusable.names].map(disabledHookOriginalName));
  const gone = new Set(stored.unusable.folder ? []
    : active.diff.filter((entry) => entry.state === "removed" && !storedNames.has(entry.hook.fileName)).map((entry) => entry.hook.fileName));
  return { ...active, stored, gone };
}

export interface LoadedHookConfig {
  path: string;
  exists: boolean;
  // Empty when config is absent or unparsable.
  entries: HookConfigEntry[];
  // Non-fatal parser warnings.
  warnings: string[];
  // Fatal handler or binary-only rejections.
  errors: string[];
  // Its `disableAllHooks`. It counts only once the person confirmed this text.
  disablesAll?: boolean;
  // What the file says while a program or file it names is not there: none of it runs.
  unanchored?: HookConfigEntry[];
  // Hash config bytes and every referenced script; null when config is absent.
  trustHash: string | null;
  // The file, or a script it starts, is there but cannot be read, or the file is no JSON document.
  unusable?: true;
}

// Reads config and referenced scripts for hashing; never executes them. Missing config yields no entries.
export function loadHookConfig(
  configPath: string = defaultHooksConfigPath(),
  scriptBaseDir = dirname(configPath),
): LoadedHookConfig {
  const read = readEntryState(configPath, (path) => readFileSync(path));
  if (read.state !== "good") {
    if (read.state === "unusable") log.warn("hook-config-trust: read failed %s: %s", configPath, (read.error as Error).message);
    return { path: configPath, exists: false, entries: [], warnings: [], errors: [], trustHash: null,
      ...(read.state === "unusable" ? { unusable: true as const } : {}) };
  }
  const raw = read.value;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.toString("utf-8"));
  } catch {
    // Malformed config yields an audited fatal error and no runnable entries; hashing its bytes detects later repairs.
    log.warn("hook-config-trust: JSON parse failed %s", configPath);
    return {
      path: configPath,
      exists: true,
      entries: [],
      warnings: [],
      errors: ["hooks.json: not valid JSON"],
      trustHash: hashBytesOnly(raw),
      unusable: true,
    };
  }

  const parsed = parseHookConfig(parsedJson);
  try { bindHookConfigPaths(parsed.entries, scriptBaseDir); }
  catch {
    return { path: configPath, exists: true, entries: [], warnings: parsed.warnings,
      errors: [...parsed.errors, "hooks.json: configuration directory cannot be resolved"], trustHash: hashBytesOnly(raw), unusable: true };
  }
  const { trustHash, errors: anchorErrors, fileDependencies, unusable } = hashHookConfigDefinition(raw, parsed.entries);

  return {
    path: configPath,
    exists: true,
    // Refused anchors supply no runnable commands; invalid matchers retain their inert denial guards.
    entries: (anchorErrors.length ? parsed.entries.filter((entry) => entry.matcherError) : parsed.entries)
      .map((entry) => ({ ...entry, configPath, reviewedHash: trustHash, fileDependencies: fileDependencies.get(entry.id) })),
    ...(anchorErrors.length ? { unanchored: parsed.entries.filter((entry) => !entry.matcherError) } : {}),
    warnings: parsed.warnings,
    errors: [...parsed.errors, ...anchorErrors],
    disablesAll: isRecord(parsedJson) && parsedJson.disableAllHooks === true,
    trustHash,
    ...(unusable ? { unusable: true as const } : {}),
  };
}

/** One look, when a list of hooks opens, for the program that the runner would start: the same search with the same environment. */
export function missingHookProgram(hook: { event: HookEvent; command: readonly string[]; env?: Record<string, string>; handlerType?: "http"; unconfirmed?: string }, bundled = false): MissingHookProgram | undefined {
  // An entry that only refuses calls runs nothing.
  if (hook.handlerType === "http" || hook.unconfirmed !== undefined) return undefined;
  const program = expandLeadingTilde(hook.command[0]);
  const missing = (name: string): MissingHookProgram => ({ program: name, guard: (BLOCKING_HOOK_EVENTS as readonly HookEvent[]).includes(hook.event) });
  return withLocalityDecision(() => {
    if (/[\\/]/u.test(program)) {
      const gone = windowsObligationsApply() ? admitWindowsLookupPaths([program], "preview").get(program)?.kind === "missing" : isEntryMissing(program);
      if (gone) return missing(program);
    }
    if (bundled || !isLoneShellScript(hook.command)) {
      return /[\\/]/u.test(program) || findHostProgram(program, buildSafeChildEnv(hook.env)) !== null ? undefined : missing(program);
    }
    try {
      resolveShell();
      return undefined;
    } catch (error) {
      if (!(error instanceof ShellMismatchError)) throw error;
      return missing(hookShellName());
    }
  });
}

// `unusable`: something the command names is there but cannot be read, so the hash does not say that the hook was changed.
// `packageRoot`: the folder of the extension that brings the command. Ave gives it a new name at every start, so a path inside counts by its place in it.
export function hashHookCommandFiles(command: readonly string[], configDir: string, packageRoot?: string): { hash: string; files: string[]; errors: string[]; unusable: boolean } {
  return withLocalityDecision(() => {
    const hasher = createHash("sha256");
    // No argument can hold the null character, so none can pass for a file of the package.
    const named = (path: string): string => packageRoot !== undefined && isAbsolute(path) && isResolvedPathWithin(packageRoot, path)
      ? `\0package\0${trustAnchorKey(relative(packageRoot, path))}` : path;
    hasher.update(JSON.stringify(command.map(named)));
    const errors: string[] = [];
    const files = new Set<string>();
    let unusable = false;
    let cwd: string;
    try {
      cwd = resolveHookConfigDirectory(configDir);
    } catch {
      return { hash: hasher.digest("hex"), files: [], errors: ["configuration directory cannot be resolved"], unusable: true };
    }
    hasher.update("\0cwd\0").update(trustAnchorKey(named(cwd)));
    const nativeWindows = windowsObligationsApply();
    const operands = command.flatMap((raw, index) => {
      if (raw.startsWith("-")) return [];
      const token = expandLeadingTilde(raw);
      const executable = index === 0;
      // A bare executable is PATH-resolved; operands are always resolved against the bound cwd.
      if (executable && !isAbsolute(token) && !token.includes("/") && !token.includes(sep)) return [];
      if (nativeWindows && !executable && /^[a-z][a-z0-9+.-]+:\/\//iu.test(token)) return [];
      return [{ index, candidate: pathResolve(cwd, token), executable }];
    });
    const windowsPaths = nativeWindows ? admitWindowsLookupPaths(operands.map(operand => operand.candidate), "preview") : undefined;
    for (const { index, candidate, executable } of operands) {
      const admitted = windowsPaths?.get(candidate);
      const isThere = () => windowsPaths !== undefined && admitted === undefined || !isEntryMissing(candidate);
      try {
        if (windowsPaths !== undefined && admitted === undefined) throw new Error("Hook operand could not be admitted");
        if (admitted?.kind === "missing" && !executable) continue;
        const target = admitted?.target ?? realpathSync(candidate);
        if (admitted === undefined ? !statSync(target).isFile() : admitted.kind !== "file") {
          // An operand may be a folder; an executable may not.
          if (executable) {
            errors.push("hook executable is not a regular file");
            unusable ||= isThere();
          }
          continue;
        }
        const bytes = readFileSync(target);
        hasher.update(`\0file:${index}\0`).update(trustAnchorKey(named(candidate))).update("\0").update(trustAnchorKey(named(target))).update("\0").update(createHash("sha256").update(bytes).digest());
        files.add(target);
      } catch (error) {
        unusable ||= isThere();
        const code = (error as NodeJS.ErrnoException).code;
        if (!executable && (code === "ENOENT" || code === "ENOTDIR")) continue;
        errors.push(`file operand ${index} cannot be resolved or read`);
        hasher.update(`\0unreadable:${index}\0`);
      }
    }
    if (files.size === 0) errors.push("command has no regular-file trust anchor");
    return { hash: hasher.digest("hex"), files: [...files], errors, unusable };
  });
}

export function hashHookConfigDefinition(raw: Buffer, entries: readonly HookConfigEntry[]): {
  trustHash: string; errors: string[]; fileDependencies: ReadonlyMap<string, readonly string[]>; unusable: boolean;
} {
  return withLocalityDecision(() => {
    const hasher = createHash("sha256").update(raw);
    const errors: string[] = [];
    const fileDependencies = new Map<string, readonly string[]>();
    let unusable = false;
    for (const entry of entries) {
      if (entry.handlerType === "http") continue;
      if (!entry.configDir) {
        errors.push(`hooks.json: ${entry.id} configuration directory is missing`);
        continue;
      }
      const result = hashHookCommandFiles(entry.command, entry.configDir);
      hasher.update("\0").update(entry.id).update("\0").update(result.hash);
      errors.push(...result.errors.map((error) => `hooks.json: ${entry.id} ${error}`));
      fileDependencies.set(entry.id, result.files);
      unusable ||= result.unusable;
    }
    return { trustHash: hasher.digest("hex"), errors, fileDependencies, unusable };
  });
}

export function bindHookConfigPaths(entries: HookConfigEntry[], baseDirectory: string): void {
  const configDir = resolveHookConfigDirectory(baseDirectory);
  for (const entry of entries) {
    entry.configDir = configDir;
    const executable = entry.command[0];
    if (executable === undefined) continue;
    const expanded = expandLeadingTilde(executable);
    if (isAbsolute(expanded) || expanded.includes("/") || expanded.includes(sep)) {
      entry.command = [pathResolve(configDir, expanded), ...entry.command.slice(1)];
    }
  }
}

function resolveHookConfigDirectory(path: string): string {
  if (windowsObligationsApply()) {
    const admitted = admitWindowsLookupPaths([path], "preview").get(path);
    if (admitted?.kind === "dir") return admitted.target;
  } else {
    const resolved = realpathSync(path);
    if (statSync(resolved).isDirectory()) return resolved;
  }
  throw new Error("Hook configuration directory is unavailable");
}

// Normalize path separators before hashing so platform spelling changes do not re-quarantine the same script.
export function trustAnchorKey(anchorPath: string): string {
  return anchorPath.replaceAll("\\", "/");
}

function hashBytesOnly(raw: Buffer): string {
  return sha256Hex(raw);
}

// The synthetic pre event anchors trust only; dispatch uses each config entry's event.
export function syntheticConfigHook(loaded: LoadedHookConfig): DiscoveredHook | null {
  if (!loaded.exists || loaded.trustHash === null) return null;
  return {
    path: loaded.path,
    fileName: HOOKS_CONFIG_FILENAME,
    hookType: "pre",
    sha256: loaded.trustHash,
    size: 0,
    judges: judgedCalls(loaded.entries),
    ...(loaded.disablesAll ? { disablesAll: true } : {}),
  };
}
