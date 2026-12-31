// Renderer calls may answer or dismiss staged alerts but cannot raise plugin alerts.
import { ipcMain } from "electron";
import { createCoreChannels, createCoreCommands } from "../core-command.js";
import { UNAUTHORIZED_FRAME, admitHostRendererSender } from "../gated.js";
import { ALERTS } from "../../contract/app-contract.js";
import type { IpcDeps } from "../types.js";
import type { AlertCard, AlertCardClosedReason, AlertKindRow, SetAlertKindResult, SetAlertOsNotificationsResult } from "../../shared/alerts-types.js";

import { AlertPredecessorAccess } from "./alert-predecessor.js";
import { ensureSuggestionsSession } from "../../main/suggestions-session.js";
import type { GitMarketplacePort } from "./git-marketplace.js";

function isClosedReason(value: unknown): value is AlertCardClosedReason {
  return value === "accepted" || value === "dismissed";
}

export function registerAlertsHandlers(deps: IpcDeps, marketplace: () => Promise<Pick<GitMarketplacePort, "catalog" | "getRetirementEntry" | "uninstallInstalled" | "asOneOperation">>): void {
  const { alertsService } = deps;
  const predecessors = new AlertPredecessorAccess(deps, marketplace);

  const commands = createCoreCommands();
  const { handleCall } = createCoreChannels(commands);
  const removePredecessor = commands.command(ALERTS.removePredecessor, ({ kindKey }: { kindKey?: unknown }) => predecessors.remove(kindKey));

  ipcMain.handle(ALERTS.removePredecessor, (e, kindKey: unknown, ...extra: unknown[]) => {
    if (!admitHostRendererSender(e, ALERTS.removePredecessor)) return UNAUTHORIZED_FRAME;
    if (extra.length > 0) return { ok: false, error: "invalid-arguments" };
    return removePredecessor({ kindKey });
  });

  handleCall(ALERTS.listKinds, [], async (): Promise<AlertKindRow[]> => predecessors.present(await alertsService?.listKinds() ?? []));

  handleCall(ALERTS.setKind, ["kindKey", "patch"], async ({ kindKey, patch }: { kindKey?: unknown; patch?: unknown }): Promise<SetAlertKindResult> => {
    if (!alertsService) return { ok: false, error: "no-alerts-service" };
    const result = await alertsService.setKind(kindKey, patch);
    return "error" in result ? result : (await predecessors.present([result]))[0]!;
  });

  handleCall(ALERTS.setOsNotificationsEnabled, ["enabled"], async ({ enabled }: { enabled?: unknown }): Promise<SetAlertOsNotificationsResult> => {
    if (!alertsService) return { ok: false, error: "no-alerts-service" };
    return alertsService.setOsNotificationsEnabled(enabled);
  });

  handleCall(ALERTS.cardClosed, ["alertId", "reason"], ({ alertId, reason }: { alertId?: unknown; reason?: unknown }) => {
    if (typeof alertId !== "string" || !isClosedReason(reason)) return { ok: false, error: "invalid-arguments" };
    if (!alertsService) return { ok: false, error: "no-alerts-service" };
    return { ok: alertsService.cardClosed(alertId, reason) };
  });

  handleCall(ALERTS.listOpen, [], async (): Promise<AlertCard[]> => {
    const cards = alertsService?.listOpen() ?? [];
    // Ensure the Suggestions conversation exists before returning cards addressed to it.
    if (!cards.length) return cards;
    await ensureSuggestionsSession(deps.memoryManager);
    // Do not replay a card withdrawn while storage was pending.
    return alertsService?.listOpen() ?? [];
  });
}
