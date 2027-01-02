import { basename, join } from "node:path";
import { defaultHooksDir, hookMatcherError } from "./hook-discovery.js";
import { discoverHookTrustFiles } from "./hook-config-trust.js";
import { buildHookRegistry, type HookRegistryEntry } from "./hook-registry.js";
import { disabledHookOriginalName, LEGACY_HOOK_DISABLE_NOTICE, readHookDisableCause } from "./hook-disable-state.js";

/** What a faulty file means for the person: tool calls are refused because of it, it does not run, or only a part of it is not applied. */
export type HookFaultEffect = "refuses" | "off" | "part";

// Quarantine must not erase a broken guard. Repair or remove its file to clear it.
export function collectHookMatcherDiagnostics(
  hooksDir = defaultHooksDir(),
  disabledDir = join(hooksDir, ".disabled"),
): { notices: string[]; guards: HookRegistryEntry[]; faults: { fileName: string; effect: HookFaultEffect }[] } {
  const notices: string[] = [];
  const guards: HookRegistryEntry[] = [];
  // One line for each hook, by the name the person gave it, with its strongest effect.
  const faults = new Map<string, HookFaultEffect>();
  const activeNames = new Set<string>();
  const fault = (path: string, stored: boolean, effect: HookFaultEffect) => {
    const fileName = stored ? disabledHookOriginalName(basename(path)) ?? basename(path) : basename(path);
    // A stored copy beside a hook of the same name changes nothing unless it still refuses calls.
    if (effect !== "refuses" && stored && activeNames.has(fileName)) return;
    if (effect === "refuses" || !faults.has(fileName)) faults.set(fileName, effect);
  };
  for (const [dir, disabled] of [[hooksDir, false], [disabledDir, true]] as const) {
    const { scripts, configs } = discoverHookTrustFiles(dir, disabled);
    if (!disabled) for (const { path } of [...scripts, ...configs.filter((config) => config.exists)]) activeNames.add(basename(path));
    const guardedScripts = scripts.filter((hook) => !disabled || readHookDisableCause(hook.path) !== "user");
    for (const hook of guardedScripts) {
      const invalid = hookMatcherError(hook.matcher);
      if (invalid) fault(hook.path, disabled, hook.hookType === "pre" || hook.hookType === "perm" ? "refuses" : "off");
      if (invalid) notices.push(`${hook.path}: matcher ${JSON.stringify(hook.matcher)} refused: ${invalid}${hook.hookType === "pre" || hook.hookType === "perm" ? "; all tool calls for this event are denied" : "; observation hook will not run"}`);
      if (invalid && disabled && readHookDisableCause(hook.path) === "legacy") notices.push(`${hook.path}: ${LEGACY_HOOK_DISABLE_NOTICE}`);
    }
    guards.push(...buildHookRegistry(guardedScripts, []).filter((entry) => entry.matcherError));
    for (const config of configs) {
      if (disabled && readHookDisableCause(config.path) === "user") continue;
      notices.push(...[...config.errors, ...config.warnings].map((notice) => `${config.path}: ${notice}`));
      if (config.errors.length && disabled && readHookDisableCause(config.path) === "legacy") notices.push(`${config.path}: ${LEGACY_HOOK_DISABLE_NOTICE}`);
      const configGuards = buildHookRegistry([], config.entries).filter((entry) => entry.matcherError);
      guards.push(...configGuards);
      // With an error nothing in the file runs; a warning leaves out or changes only what it names.
      if (configGuards.some((entry) => entry.event === "pre" || entry.event === "perm")) fault(config.path, disabled, "refuses");
      else if (config.errors.length) fault(config.path, disabled, "off");
      else if (config.warnings.length) fault(config.path, disabled, disabled ? "off" : "part");
    }
  }
  return { notices, guards, faults: [...faults].map(([fileName, effect]) => ({ fileName, effect })) };
}
