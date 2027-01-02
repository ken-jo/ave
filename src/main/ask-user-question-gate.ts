// FIFO questions appear in the composer dock; this broker does not enforce permission policy.
import { approvalPresentationDenial, requireApprovalCardPresenters, UnattendedApprovalPresentationError } from "../permissions/approval-presentation.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";
import { nobodyToAsk } from "../shared/turn-start.js";
import { unansweredCardCloseMs } from "../shared/unanswered-card-close.js";
import { randomUUID } from "node:crypto";
import { ASK_USER_QUESTION_RESPOND_CHANNEL, ASK_USER_QUESTION_TIMEOUT_CHANNEL } from "../contract/app-contract.js";
import { registeredSurface, type SurfaceRef } from "../permissions/approval-surface-registry.js";
import { approvalCardDelivery } from "../permissions/approval-presentation.js";
import type { RequestedOutputPage } from "../permissions/requested-output-approval.js";
import type { NotificationService } from "./notification-service.js";
import { createLogger } from "../lib/logger.js";
import {
  MAX_FREE_TEXT_LENGTH,
  MAX_PLACEHOLDER_LENGTH,
  MAX_QUESTIONS_PER_CARD,
} from "../shared/ask-user-question-limits.js";
import { t } from "../i18n/index.js";
const log = createLogger("ave");

// Multi-question cards paginate answers and show a final review page.
export interface AskUserQuestionItem {
  question: string;
  // Up to 3 visible choices, each ≤ 20 Korean chars. Empty only when `allowFreeText` is set — every question must offer at least one way to answer, and a
  // free-text field is one.
  choices: string[];
  // Index of the model's top recommendation in `choices` (0 or 1 across the array).
  recommendedIndex?: number;
  // Indices in `choices` of secondary recommendations (disjoint with recommendedIndex).
  altIndices?: number[];
  allowMultiple?: boolean;
  // Render a free-text field as the last answer row. This is the only way a typed answer exists: a choice label is a button, so a model that wants typing
  // has to ask for the field rather than name it in `choices`.
  allowFreeText?: boolean;
  // Placeholder for the free-text field (≤ 40 chars). Only read when `allowFreeText`.
  placeholder?: string;
  // Confirm-step row label override (≤ 10 Korean chars). Falls back to a truncated question.
  summaryHint?: string;
}

export interface AskUserQuestionRequest {
  id: string;
  // Window-wide requests must name the asking conversation so only its tile draws and resolves the card.
  sessionId: string;
  questions: AskUserQuestionItem[];
  createdAt: number;
}

// One answer inside a multi-question response.
export interface AskUserQuestionAnswer {
  // Single-select selected label. Mutually exclusive with `choices`.
  choice?: string;
  // Multi-select selected labels (only present when the question was declared `allowMultiple: true`). Always a fresh array in request order; empty array
  // is normalized to undefined upstream.
  choices?: string[];
  // What the user typed, present only for a question that declared `allowFreeText`. Kept in its own field rather than folded into `choice`/`choices` so
  // the reader of the result can always tell a label the model itself wrote from text the user typed.
  freeText?: string;
}

export interface AskUserQuestionResponse {
  requestId: string;
  // Per-question answers, in the same order as the request's `questions`. Length matches `questions.length` when the card is confirmed.
  answers?: AskUserQuestionAnswer[];
  // Card-level dismissal — every question abandoned at once.
  dismissed?: boolean;
  reasonCode?: "unattended-approval-denied";
}

// 1–4 questions per card. Cap is shared between tool input validation and gate.
export { MAX_QUESTIONS_PER_CARD };

export const IPC_ASK_USER_QUESTION_RESPOND = ASK_USER_QUESTION_RESPOND_CHANNEL;

interface PendingEntry {
  request: AskUserQuestionRequest;
  recipient: SurfaceRef | null;
  delivery?: AbortController;
  resolve: (response: AskUserQuestionResponse) => void;
  // Every terminal path clears timer, abort listener, and pending state to prevent leaks on reused controllers.
  cleanup: () => void;
}

function retireQuestion(entry: PendingEntry): void {
  entry.delivery?.abort();
  const previous = entry.recipient;
  if (!previous) return;
  entry.recipient = null;
  try {
    approvalCardDelivery().retireQuestion(previous, entry.request.id);
  } catch {
    // A closing window must not block delivery to its successor or settlement.
  }
}

function normalizeQuestion(value: unknown): AskUserQuestionItem | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const question = value as Record<string, unknown>;
  if (typeof question.question !== "string" || question.question.trim().length === 0) return null;
  const allowFreeText = question.allowFreeText === true;
  if (!Array.isArray(question.choices) || question.choices.length > 3) return null;
  // A question with neither chips nor a typed field renders with no answer at all, leaving the user only the skip button.
  if (question.choices.length === 0 && !allowFreeText) return null;
  if (
    question.choices.some(
      (choice) =>
        typeof choice !== "string" ||
        choice.trim().length === 0 ||
        choice.trim().length > 20,
    )
  ) {
    return null;
  }

  const choices = question.choices.map((choice) => (choice as string).trim());
  if (new Set(choices).size !== choices.length) return null;
  const recommendedIndex =
    Number.isInteger(question.recommendedIndex) &&
    Number(question.recommendedIndex) >= 0 &&
    Number(question.recommendedIndex) < choices.length
      ? Number(question.recommendedIndex)
      : undefined;
  const altIndices = Array.isArray(question.altIndices)
    ? [...new Set(question.altIndices.filter(
        (index): index is number =>
          Number.isInteger(index) &&
          Number(index) >= 0 &&
          Number(index) < choices.length &&
          Number(index) !== recommendedIndex,
      ).map(Number))]
    : undefined;

  const placeholder =
    typeof question.placeholder === "string" ? question.placeholder.trim() : "";

  return {
    question: question.question.trim(),
    choices,
    recommendedIndex,
    altIndices: altIndices && altIndices.length > 0 ? altIndices : undefined,
    allowMultiple: question.allowMultiple === true ? true : undefined,
    allowFreeText: allowFreeText ? true : undefined,
    placeholder:
      allowFreeText && placeholder.length > 0 && placeholder.length <= MAX_PLACEHOLDER_LENGTH
        ? placeholder
        : undefined,
    summaryHint:
      typeof question.summaryHint === "string" && question.summaryHint.trim().length > 0
        ? question.summaryHint.trim()
        : undefined,
  };
}

function normalizeResponse(
  request: AskUserQuestionRequest,
  response: AskUserQuestionResponse,
): AskUserQuestionResponse | null {
  if (response.dismissed === true) {
    return { requestId: request.id, dismissed: true };
  }
  if (!Array.isArray(response.answers) || response.answers.length !== request.questions.length) {
    return null;
  }

  const answers: AskUserQuestionAnswer[] = [];
  for (const [index, question] of request.questions.entries()) {
    const answer = response.answers[index];
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;

    // Typed text is bound to the request the same way a label is: it is admissible only where the question asked for the field, so a renderer cannot invent
    // an answer channel the model never opened.
    let freeText: string | undefined;
    if (answer.freeText !== undefined) {
      if (question.allowFreeText !== true) return null;
      if (typeof answer.freeText !== "string") return null;
      const typed = answer.freeText.trim();
      if (typed.length === 0 || typed.length > MAX_FREE_TEXT_LENGTH) return null;
      freeText = typed;
    }
    const typedPart = freeText !== undefined ? { freeText } : {};

    if (question.allowMultiple) {
      if (answer.choices !== undefined && !Array.isArray(answer.choices)) return null;
      const picked = answer.choices ?? [];
      if (picked.some((choice) => typeof choice !== "string" || !question.choices.includes(choice))) {
        return null;
      }
      const selected = new Set(picked);
      if (selected.size !== picked.length) return null;
      if (selected.size === 0 && freeText === undefined) return null;
      const chosen = question.choices.filter((choice) => selected.has(choice));
      answers.push({ ...(chosen.length > 0 ? { choices: chosen } : {}), ...typedPart });
      continue;
    }

    if (answer.choice !== undefined) {
      if (typeof answer.choice !== "string" || !question.choices.includes(answer.choice)) return null;
      answers.push({ choice: answer.choice, ...typedPart });
      continue;
    }
    if (freeText === undefined) return null;
    answers.push(typedPart);
  }

  return { requestId: request.id, answers };
}

// Per-session cap on concurrent pending questions. Without this, a misbehaving assistant could chain many `ask_user_question` calls in one turn and bury
// the renderer in cards. 5 is generous for legitimate workflows (decision tree branches) and tight enough that abuse is obvious.
// Counted for the asking conversation alone: questions waiting in other conversations, which may now wait without end, must not refuse this one.
const MAX_CONCURRENT_PENDING = 5;
// Notify every renderer when a question ends so copies in other windows cannot remain answerable.
export const IPC_ASK_USER_QUESTION_TIMEOUT = ASK_USER_QUESTION_TIMEOUT_CHANNEL;

// Resolve the live surface for each send, preferring the asking session’s window, then primary or last-focused main window.
export type QuestionSurfaceResolver = (sessionId: string) => SurfaceRef | null;

/** The paired pages that may answer for a conversation. The approval gate knows them; questions have no list of their own. */
export interface QuestionPages {
  hasPageRecipient(sessionId: string): boolean;
  pageShowsConversation(page: RequestedOutputPage, sessionId: string): boolean;
}
const PAGE_LEFT_CHECK_MS = 1_000;

export class AskUserQuestionGate {
  private readonly pending = new Map<string, PendingEntry>();
  /** A fixed wait that a caller gave this gate (tests); without one each question takes the person's setting when it opens. 0 never closes it. */
  private readonly timeoutMs: number | undefined;
  private readonly notificationService?: NotificationService;
  private readonly resolveSurface: QuestionSurfaceResolver;
  private readonly pages?: QuestionPages;

  constructor(
    surface: SurfaceRef | QuestionSurfaceResolver,
    timeoutMs?: number,
    notificationService?: NotificationService,
    pages?: QuestionPages,
  ) {
    this.pages = pages;
    this.timeoutMs = timeoutMs;
    this.notificationService = notificationService;
    this.resolveSurface = typeof surface === "function" ? surface : () => surface;
  }

  ask(input: {
    // 1–4 questions to ask in a single composer-dock card. Anything outside that range is rejected up-front so the renderer never has to defend against
    // malformed multi-question shapes.
    questions: AskUserQuestionItem[];
    // Conversation the asking turn belongs to; routes the card to its tile.
    sessionId: string;
    abortSignal?: AbortSignal;
  }): Promise<AskUserQuestionResponse> {
    const unattended = approvalPresentationDenial();
    if (unattended) return Promise.resolve({ requestId: "", dismissed: true, reasonCode: unattended });
    if (!Array.isArray(input.questions) || input.questions.length === 0 || input.questions.length > MAX_QUESTIONS_PER_CARD) {
      return Promise.resolve({
        requestId: "",
        dismissed: true,
      });
    }
    const normalizedQuestions = input.questions.map(normalizeQuestion);
    if (normalizedQuestions.some((question) => question === null)) {
      return Promise.resolve({ requestId: "", dismissed: true });
    }
    const req: AskUserQuestionRequest = {
      id: randomUUID(),
      sessionId: input.sessionId,
      questions: normalizedQuestions as AskUserQuestionItem[],
      createdAt: Date.now(),
    };
    // Enforce concurrent-pending cap before scheduling anything.
    if ([...this.pending.values()].filter((entry) => entry.request.sessionId === req.sessionId).length >= MAX_CONCURRENT_PENDING) {
      return Promise.resolve({
        requestId: req.id,
        dismissed: true,
      });
    }
    const recipient = this.recipientFor(req);
    // On a host without a window a page counts only in the turn of the person who sits at it; the turn itself knows, and may learn otherwise later.
    const turn = turnExtensionPolicyContext.getStore();
    const atPage = () => (turn === undefined || !nobodyToAsk(turn)) && this.pages?.hasPageRecipient(req.sessionId) === true;
    if (!recipient && !atPage()) {
      return Promise.resolve({ requestId: req.id, dismissed: true });
    }
    if (input.abortSignal?.aborted) {
      return Promise.resolve({ requestId: req.id, dismissed: true });
    }
    try {
      // For a single question we surface the prompt verbatim; for a multi-question card we surface the count + first prompt so the OS-toast preview is
      // informative but not flooded.
      const previewBody =
        req.questions.length === 1
          ? req.questions[0].question
          : t("be_askUserQuestionGate.multiQuestionPreview", { count: String(req.questions.length), first: req.questions[0].question });
      this.notificationService?.fire({
        kind: "ask-user",
        title: t("be_askUserQuestionGate.notificationTitle"),
        body: previewBody,
        contextRef: { questionId: req.id },
      });
    } catch {
      // notification failure must never block the gate
    }
    return new Promise<AskUserQuestionResponse>((resolve) => {
      // The value that holds now: a later change of the setting does not touch this question. None means no timer at all.
      const waitMs = this.timeoutMs ?? unansweredCardCloseMs();
      const timer = waitMs > 0 ? setTimeout(() => {
        cleanup();
        // ignore send failures — the resolve below clears the gate either way
        resolve({ requestId: req.id, dismissed: true });
      }, waitMs) : undefined;
      const abortListener = input.abortSignal
        ? () => {
            cleanup();
            resolve({ requestId: req.id, dismissed: true });
          }
        : null;
      // Every terminal path (answer, timeout, abort, send failure, dispose) runs this once, so every copy of the card is taken down whichever way the question ended.
      let settled = false;
      let pageLeft: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        this.pending.delete(req.id);
        clearTimeout(timer);
        clearInterval(pageLeft);
        if (abortListener) input.abortSignal?.removeEventListener("abort", abortListener);
        if (settled) return;
        settled = true;
        retireQuestion(entry);
      };
      if (abortListener) {
        input.abortSignal?.addEventListener("abort", abortListener, { once: true });
      }
      const entry: PendingEntry = { request: req, recipient, resolve, cleanup };
      this.pending.set(req.id, entry);
      // No window has the question: it waits for the page, and is abandoned once neither a page nor a window could answer it.
      const waitAtPage = () => {
        pageLeft = setInterval(() => {
          if (atPage() || this.recipientFor(req)) return;
          cleanup();
          resolve({ requestId: req.id, dismissed: true });
        }, PAGE_LEFT_CHECK_MS);
      };
      const failed = (err: unknown) => {
        if (settled || entry.recipient !== recipient) return;
        if (!(err instanceof UnattendedApprovalPresentationError) && atPage()) {
          retireQuestion(entry);
          waitAtPage();
          return;
        }
        cleanup();
        log.warn(
          "ask-user-question send failed: %s",
          (err as Error).message,
        );
        resolve({
          requestId: req.id,
          dismissed: true,
          ...(err instanceof UnattendedApprovalPresentationError ? { reasonCode: err.reasonCode } : {}),
        });
      };
      if (recipient) this.deliver(entry, recipient, failed);
      else waitAtPage();
    });
  }

  /** The open questions of the conversation a paired page shows, its helpers' included. */
  listForPage(page: RequestedOutputPage): AskUserQuestionRequest[] {
    return [...this.pending.values()].map(({ request }) => request).filter(({ sessionId }) => this.pages?.pageShowsConversation(page, sessionId) === true);
  }

  /** Takes a page's answer under the same rules as a window's. The first valid answer wins. */
  async resolveFromPage(response: AskUserQuestionResponse, page: RequestedOutputPage): Promise<boolean> {
    if (!await page.authority.refreshCurrent()) return false;
    const entry = this.pending.get(response.requestId);
    return entry !== undefined && this.pages?.pageShowsConversation(page, entry.request.sessionId) === true && this.settle(entry, response);
  }

  resolve(response: AskUserQuestionResponse, surface: SurfaceRef): boolean {
    const entry = this.pending.get(response.requestId);
    const recipient = registeredSurface(surface);
    return entry !== undefined && recipient !== null && recipient !== undefined && recipient === this.recipientFor(entry.request) && this.settle(entry, response);
  }

  private settle(entry: PendingEntry, response: AskUserQuestionResponse): boolean {
    const normalized = normalizeResponse(entry.request, response);
    if (!normalized) return false;
    entry.cleanup();
    entry.resolve(normalized);
    return true;
  }

  disposeAll(): void {
    for (const [id, entry] of this.pending) {
      entry.cleanup();
      entry.resolve({ requestId: id, dismissed: true });
    }
    this.pending.clear();
  }

  // A mounted renderer only requests a snapshot once. Move the live card without
  // restarting the timeout or issuing another notification.
  refreshRecipients(): void {
    for (const entry of this.pending.values()) {
      try {
        const next = this.recipientFor(entry.request);
        if (next === entry.recipient) continue;
        retireQuestion(entry);
        if (!next) continue;
        entry.recipient = next;
        this.deliver(entry, next, err => log.warn("ask-user-question hand-off failed: %s", String(err)));
      } catch (err) {
        // Leave the question pending for replay or the next route change.
        log.warn("ask-user-question hand-off failed: %s", String(err));
      }
    }
  }

  // Late-loading renderers replay pending questions for their owned sessions so window closure cannot strand the turn.
  listPending(surface: SurfaceRef): AskUserQuestionRequest[] {
    const recipient = registeredSurface(surface);
    const requests: AskUserQuestionRequest[] = [];
    if (recipient) for (const entry of this.pending.values()) {
      if (this.recipientFor(entry.request) !== recipient) continue;
      if (entry.recipient !== recipient) {
        retireQuestion(entry);
        entry.recipient = recipient;
      }
      requests.push(entry.request);
    }
    return requests;
  }

  private deliver(entry: PendingEntry, target: SurfaceRef, failed: (error: unknown) => void): void {
    const delivery = new AbortController();
    entry.delivery = delivery;
    try {
      void Promise.resolve(requireApprovalCardPresenters().presentQuestionCard(target, entry.request, delivery.signal))
        .catch(error => { if (!delivery.signal.aborted) failed(error); });
    } catch (error) { failed(error); }
  }

  private recipientFor(request: AskUserQuestionRequest): SurfaceRef | null {
    return registeredSurface(this.resolveSurface(request.sessionId));
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}
