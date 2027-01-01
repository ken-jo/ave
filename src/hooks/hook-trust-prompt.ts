// Boot quarantines every new or changed hook without prompting or silently allowing it; production enrollment requires a user-keyboard accept command (docs/architecture/permission-policy-design.md).
import { existsSync } from "node:fs";
import {
  buildAcceptedAtMap,
  defaultDisabledDir,
  defaultLockfilePath,
  defaultHooksDir,
  diffAgainstLockfile,
  disableHook,
  discoverHooks,
  ensureHooksDirectory,
  HookListUnreadableError,
  persistLockfile,
  reportDamagedHookList,
  settleHookList,
  type DiscoveredHook,
  type HookDiff,
  type LockfileShape,
} from "./hook-discovery.js";
import {
  HOOKS_CONFIG_FILENAME,
  defaultHooksConfigPath,
  loadHookConfig,
  syntheticConfigHook,
  discoverHookTrustFiles,
} from "./hook-config-trust.js";
import { disabledHookOriginalName } from "./hook-disable-state.js";
import type { HookConfigEntry } from "./hook-config.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("hook-trust");

export interface TrustPromptDecision {
  fileName: string;
  trust: boolean;
}

export interface TrustPromptDispatcher {
  // Surface the diff to the user. Returns the decision array. The orchestrator already filters `removed` entries (no UX needed).
  prompt(diff: HookDiff[]): Promise<TrustPromptDecision[]>;
}

export interface RunHookTrustOptions {
  sourceId?: string;
  hooksDir?: string;
  lockfilePath?: string;
  disabledDir?: string;
  // Test dispatcher. Production omits this so every untrusted hook is auto-disabled (strict-deny).
  promptDispatcher?: TrustPromptDispatcher;
}

export interface RunHookTrustResult {
  // Includes the synthetic config trust unit when trusted.
  trustedHooks: DiscoveredHook[];
  disabledHooks: DiscoveredHook[];
  lockfile: LockfileShape | null;
  diff: HookDiff[];
  // Config entries remain empty unless their whole trust unit is trusted; untrusted or changed commands never reach runtime.
  trustedConfigEntries: HookConfigEntry[];
}

// Call once at boot; atomic lockfile writes serialize concurrent boots.
export async function runHookTrustWorkflow(
  options: RunHookTrustOptions = {},
): Promise<RunHookTrustResult> {
  // Fresh installs require an empty hooks directory.
  ensureHooksDirectory(options.hooksDir);

  const unreadable = new Set<string>();
  const shHooks = discoverHooks(options.hooksDir, false, unreadable);
  // The composite config hash shares script quarantine; changed or untrusted config commands must not load.
  const configPath = defaultHooksConfigPath(options.hooksDir);
  const loadedConfig = loadHookConfig(configPath);
  if (loadedConfig.unreadable) unreadable.add(HOOKS_CONFIG_FILENAME);
  const configHook = syntheticConfigHook(loadedConfig);
  const discovered = configHook ? [...shHooks, configHook] : shHooks;

  // While the list is lost every hook is unconfirmed: it stays where it is, and nothing is written.
  const { lockfile, lost } = await settleHookList(options.lockfilePath);
  const acceptedAtMap = buildAcceptedAtMap(lockfile);
  const diff = diffAgainstLockfile(discovered, lockfile, options.sourceId, { listLost: lost !== undefined, unreadable });
  if (lost === "damaged" && discovered.length > 0) reportDamagedHookList(options.lockfilePath ?? defaultLockfilePath());
  const persist = async (hooks: DiscoveredHook[]): Promise<LockfileShape | null> => {
    try {
      return await persistLockfile(hooks, options.lockfilePath, acceptedAtMap, options.sourceId);
    } catch (error) {
      if (!(error instanceof HookListUnreadableError)) throw error;
      log.warn("hook-trust: %s; it stays as it is", error.message);
      return lockfile;
    }
  };

  const newOrChanged = diff.filter(
    (d) => d.state === "new" || d.state === "changed",
  );
  const configValid = loadedConfig.errors.length === 0;
  const trusted = diff.filter((d) => d.state === "trusted"
    && (d.hook.fileName !== HOOKS_CONFIG_FILENAME || configValid)).map((d) => d.hook);
  const disabledNames = new Set(discoverHookTrustFiles(options.disabledDir ?? defaultDisabledDir(), true,
    options.hooksDir ?? defaultHooksDir()).hooks.map((hook) => disabledHookOriginalName(hook.fileName)));
  const retainedDefinitions = diff.filter((entry) => entry.state === "removed" && disabledNames.has(entry.hook.fileName)
    || entry.state === "unconfirmed" && entry.previousSha256 !== undefined)
    .map((entry) => entry.hook);

  const configTrusted = (trustedSet: DiscoveredHook[]): HookConfigEntry[] =>
    trustedSet.some((h) => h.fileName === HOOKS_CONFIG_FILENAME)
      ? loadedConfig.entries
      : [];

  if (newOrChanged.length === 0) {
    // Refresh deleted entries out of the lockfile so removed hooks stop appearing in later diffs.
    const removed = diff.filter((d) => d.state === "removed" && !disabledNames.has(d.hook.fileName));
    if (removed.length > 0 && lockfile) {
      const next = await persist([...trusted, ...retainedDefinitions]);
      return {
        trustedHooks: trusted,
        disabledHooks: [],
        lockfile: next,
        diff,
        trustedConfigEntries: configTrusted(trusted),
      };
    }
    return {
      trustedHooks: trusted,
      disabledHooks: [],
      lockfile,
      diff,
      trustedConfigEntries: configTrusted(trusted),
    };
  }

  // Test dispatcher path; production omits it and strict-denies.
  let decisions: TrustPromptDecision[];
  let promptCompleted = false;
  if (options.promptDispatcher) {
    try {
      decisions = await options.promptDispatcher.prompt(newOrChanged);
      promptCompleted = true;
    } catch (err) {
      log.warn(
        "hook-trust: prompt dispatcher failed (%s) — strict-deny applied",
        (err as Error).message,
      );
      decisions = newOrChanged.map((d) => ({ fileName: d.hook.fileName, trust: false }));
    }
  } else {
    log.info(
      "hook-trust: no prompt dispatcher (headless) — auto-disabling %d untrusted hook(s)",
      newOrChanged.length,
    );
    decisions = newOrChanged.map((d) => ({ fileName: d.hook.fileName, trust: false }));
  }

  const newlyTrusted: DiscoveredHook[] = [];
  const disabled: DiscoveredHook[] = [];
  for (const d of newOrChanged) {
    const decision = decisions.find((x) => x.fileName === d.hook.fileName);
    if (decision?.trust && (d.hook.fileName !== HOOKS_CONFIG_FILENAME || configValid)) {
      newlyTrusted.push(d.hook);
    } else {
      // Skip if the file already vanished between diff and decision.
      if (existsSync(d.hook.path)) {
        try {
          await disableHook(d.hook, options.disabledDir, promptCompleted && decision?.trust === false ? "user" : "system-quarantine");
          disabled.push(d.hook);
        } catch (err) {
          log.warn(
            "hook-trust: disable failed for %s: %s",
            d.hook.fileName,
            (err as Error).message,
          );
        }
      }
    }
  }

  const allTrusted = [...trusted, ...newlyTrusted];
  const previousDefinitions = newOrChanged.flatMap((entry) => entry.state === "changed" && entry.previousSha256
    ? [{ ...entry.hook, sha256: entry.previousSha256 }] : []);
  const next = await persist([...allTrusted, ...retainedDefinitions, ...previousDefinitions.filter((entry) =>
    !allTrusted.some((trustedHook) => trustedHook.fileName === entry.fileName))]);
  return {
    trustedHooks: allTrusted,
    disabledHooks: disabled,
    lockfile: next,
    diff,
    trustedConfigEntries: configTrusted(allTrusted),
  };
}
