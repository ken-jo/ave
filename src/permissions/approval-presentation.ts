import type { AskUserQuestionRequest } from "../main/ask-user-question-gate.js";
import type { TelegramBotApiClient } from "../main/telegram-bot-api-client.js";
import { unattendedApprovalDenial } from "../shared/turn-extension-policy.js";
import type { SurfaceRef } from "./approval-surface-registry.js";
import type { RequestedOutputCardResolution } from "../shared/requested-output-card.js";
import type { ApprovalRequest } from "./approval-gate.js";

export { unattendedApprovalDenial as approvalPresentationDenial };

export function presentApproval<T>(present: () => T): T | undefined {
  if (unattendedApprovalDenial()) return undefined;
  return present();
}

export class UnattendedApprovalPresentationError extends Error {
  constructor(readonly reasonCode: NonNullable<ReturnType<typeof unattendedApprovalDenial>>) {
    super(reasonCode);
    this.name = "UnattendedApprovalPresentationError";
  }
}

export function presentRequiredApproval<T>(present: () => T): T {
  const denial = unattendedApprovalDenial();
  if (denial) throw new UnattendedApprovalPresentationError(denial);
  return present();
}

export interface ApprovalCardPresenters {
  retireApproval(target: SurfaceRef, requestId: string, resolvedBy?: RequestedOutputCardResolution): void;
  retireQuestion(target: SurfaceRef, requestId: string): void;
  waitForRecovery(target: SurfaceRef, signal?: AbortSignal): Promise<boolean>;
  presentApprovalCard(target: SurfaceRef, card: ApprovalRequest, signal?: AbortSignal): void | Promise<void>;
  presentQuestionCard(target: SurfaceRef, card: AskUserQuestionRequest, signal?: AbortSignal): void | Promise<void>;
}

let cardPresentation: { presenters: ApprovalCardPresenters } | undefined;

/** Desktop boot owns renderer delivery. A windowless host has no renderer presenter. */
export function installApprovalCardPresenters(presenters: ApprovalCardPresenters): () => void {
  const registration = { presenters };
  cardPresentation = registration;
  return () => { if (cardPresentation === registration) cardPresentation = undefined; };
}

export function approvalCardDelivery(): ApprovalCardPresenters {
  if (!cardPresentation) throw new Error("Approval cards require a desktop host");
  return cardPresentation.presenters;
}

export function requireApprovalCardPresenters(): ApprovalCardPresenters {
  return presentRequiredApproval(approvalCardDelivery);
}

export function presentRemoteApprovalCard(
  client: Pick<TelegramBotApiClient, "sendDecisionCard">,
  ...args: Parameters<TelegramBotApiClient["sendDecisionCard"]>
): ReturnType<TelegramBotApiClient["sendDecisionCard"]> | undefined {
  return presentApproval(() => client.sendDecisionCard(...args));
}
