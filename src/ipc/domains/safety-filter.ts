import { answerHeldResult, readHeldResult } from "../../memory/held-results.js";
import { SETTINGS } from "../../shared/ipc-channels.js";
import { isSafetyFilterSettings, safetyFilterJudge, type HeldResultRead, type SafetyFilterRead, type SafetyFilterSet } from "../../shared/safety-filter.js";
import { createCoreChannels } from "../core-command.js";
import type { IpcDeps } from "../types.js";
import { broadcastSettingsFromMain } from "./settings.js";

/** The safety filter's settings and what it held back. Only the app's own window reaches them; app control and the agent have no way in. */
export function registerSafetyFilterHandlers({ settingsService }: IpcDeps): void {
  const { handleRead, handleChange } = createCoreChannels();

  handleRead(SETTINGS.safetyFilter, (): SafetyFilterRead => ({ ok: true, settings: settingsService.get("safetyFilter") }));

  handleChange(SETTINGS.safetyFilterSet, async ({ on, judge, web, extensions, hideFrom, unchecked }): Promise<SafetyFilterSet> => {
    const settings = { on, web, extensions, hideFrom, unchecked, ...(judge === undefined ? {} : { judge }) };
    if (!isSafetyFilterSettings(settings)) return { ok: false, error: "invalid-safety-filter" };
    // The chosen model may read tool results, or it is not chosen.
    if ((settings.on || settings.judge) && !safetyFilterJudge(settings, settingsService.get("decisionModels"))) {
      return { ok: false, error: "decision-model-consent-required" };
    }
    await settingsService.set("safetyFilter", settings);
    await broadcastSettingsFromMain();
    return { ok: true, settings };
  });

  const read = async (sessionId: unknown, id: unknown): Promise<HeldResultRead> => {
    const detail = typeof sessionId === "string" && typeof id === "string" ? await readHeldResult(sessionId, id) : undefined;
    return detail ? { ok: true, detail } : { ok: false, error: "held-result-gone" };
  };
  handleRead(SETTINGS.heldResult, ({ sessionId, id }) => read(sessionId, id));
  handleChange(SETTINGS.heldResultAnswer, async ({ sessionId, id, answer }): Promise<HeldResultRead> => {
    if (typeof sessionId === "string" && typeof id === "string" && (answer === "shown" || answer === "kept")) await answerHeldResult(sessionId, id, answer);
    return read(sessionId, id);
  });
}
