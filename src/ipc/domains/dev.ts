import { ipcMain } from "electron";
import {
  setRuntimePreflightOverride,
  getRuntimePreflightOverride,
  getModelPreflightThreshold,
} from "../../engine/auto-compact.js";
import { getIsPackaged, isE2eTestRuntime } from "../../boot/dev-flags.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import { createCoreChannels } from "../core-command.js";
import { CHANNELS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import { createLogger } from "../../lib/logger.js";
import { resolveContextWindowForRoute } from "../../shared/context-budget.js";

const log = createLogger("ipc-dev");

export function registerDevHandlers(deps: IpcDeps): void {
  const { handleCall } = createCoreChannels();

  // The override lives in the engine, so it is set and read where the engine runs.
  handleCall(CHANNELS.dev.setPreflightOverride, ["raw"], ({ raw }: { raw?: unknown }) => {
    if (getIsPackaged()) {
      return { ok: false, error: "production-disabled" } as const;
    }
    const n: number | null = raw === null ? null : Number(raw);
    if (n !== null && (!Number.isFinite(n) || n <= 0)) {
      return { ok: false, error: "invalid-value" } as const;
    }
    setRuntimePreflightOverride(n);
    log.info(`dev preflight override set to: ${n === null ? "(cleared)" : `${n} tokens`}`);
    return { ok: true, value: getRuntimePreflightOverride() } as const;
  });

  handleCall(CHANNELS.dev.getPreflightStatus, [], () => {
    if (getIsPackaged()) {
      return { ok: false, error: "production-disabled" } as const;
    }
    const llm = deps.settingsService.get("llm");
    const provider = llm.provider;
    // Resolve thresholds through the engine's budget path so the panel reports the value compaction actually uses.
    const route = resolveContextWindowForRoute(
      llm,
      deps.settingsService.get("marketplace").installedProviderPresets,
    );
    const model = route.model;
    const effective = getModelPreflightThreshold(provider, model, route.contextWindow, route.inputLimit);
    return {
      ok: true,
      runtimeOverride: getRuntimePreflightOverride(),
      envOverride: process.env.AVE_DEV_PREFLIGHT_OVERRIDE
        ? Number.parseInt(process.env.AVE_DEV_PREFLIGHT_OVERRIDE, 10)
        : null,
      effective,
      provider,
      model,
    } as const;
  });

  // M3 compares the same empty reply with and without the app/invoke round trip.
  // Both paths admit the host sender and exist only in the E2E runtime.
  if (isE2eTestRuntime()) {
    ipcMain.handle(CHANNELS.dev.perfNoop, (e) => {
      if (!admitHostRendererSender(e, CHANNELS.dev.perfNoop)) return UNAUTHORIZED_FRAME;
      return { ok: true } as const;
    });
    handleCall(CHANNELS.dev.perfCoreNoop, [], () => ({ ok: true } as const));
  }
}
