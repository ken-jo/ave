// Boot quarantines every new or changed hook without prompting or silently allowing it; production enrollment requires a user-keyboard accept command (docs/architecture/permission-policy-design.md).
import { acceptedTextKeeper } from "./hook-accepted-text.js";
import { existsSync } from "node:fs";
import {
  changeHookList,
  defaultDisabledDir,
  defaultLockfilePath,
  defaultHooksDir,
  disableHook,
  ensureHooksDirectory,
  settleHookList,
  type DiscoveredHook,
  type HookDiff,
  type LockfileShape,
} from "./hook-discovery.js";
import { HOOKS_CONFIG_FILENAME, lookAtHooks } from "./hook-config-trust.js";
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

  const where = { hooksDir: options.hooksDir ?? defaultHooksDir(), disabledDir: options.disabledDir ?? defaultDisabledDir(), sourceId: options.sourceId };
  const lockfilePath = options.lockfilePath ?? defaultLockfilePath();
  // While the list is lost every hook is unconfirmed: it stays where it is, and nothing is written.
  const list = await settleHookList(lockfilePath);
  const { lockfile } = list;
  // The composite config hash shares script quarantine; changed or untrusted config commands must not load.
  const { found: { config: loadedConfig }, diff, gone } = lookAtHooks(where, list);
  // Look again under the lock: the list or the hooks may have changed since.
  const change = async (accept: readonly DiscoveredHook[]): Promise<LockfileShape | null> => {
    try {
      return await changeHookList(lockfilePath, options.sourceId, (current) => {
        const now = lookAtHooks(where, { lockfile: current });
        return { gone: now.gone, accept: accept.filter((hook) => now.found.hooks.some((item) => item.fileName === hook.fileName && item.sha256 === hook.sha256)) };
      }, acceptedTextKeeper(lockfilePath, options.sourceId, where.hooksDir)) ?? lockfile;
    } catch (error) {
      // A list that cannot be written now is written by a later start or answer; it never keeps the app from starting.
      log.warn("hook-trust: %s; the list stays as it is", (error as Error).message);
      return lockfile;
    }
  };

  const newOrChanged = diff.filter(
    (d) => d.state === "new" || d.state === "changed",
  );
  const configValid = loadedConfig.errors.length === 0;
  const trusted = diff.filter((d) => d.state === "trusted"
    && (d.hook.fileName !== HOOKS_CONFIG_FILENAME || configValid)).map((d) => d.hook);

  // Lists from before this was written down do not say what an accepted hook judges.
  const unrecorded = trusted.filter((hook) => lockfile?.hooks.some((entry) => entry.sourceId === options.sourceId && entry.fileName === hook.fileName && entry.judges === undefined));

  const configTrusted = (trustedSet: DiscoveredHook[]): HookConfigEntry[] =>
    trustedSet.some((h) => h.fileName === HOOKS_CONFIG_FILENAME)
      ? loadedConfig.entries
      : [];

  if (newOrChanged.length === 0) {
    return {
      trustedHooks: trusted,
      disabledHooks: [],
      // Refresh deleted entries out of the lockfile so removed hooks stop appearing in later diffs.
      lockfile: gone.size > 0 || unrecorded.length > 0 ? await change(unrecorded) : lockfile,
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
  const next = await change([...newlyTrusted, ...unrecorded]);
  return {
    trustedHooks: allTrusted,
    disabledHooks: disabled,
    lockfile: next,
    diff,
    trustedConfigEntries: configTrusted(allTrusted),
  };
}
