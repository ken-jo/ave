// Picks the model of a conversation by its task. It decides which model answers and nothing else: no permission reads any of this.
import type { ChatRouteRef } from "../shared/chat-route.js";
import { mayReceiveContent, type DecisionModelEntry } from "../shared/decision-model.js";
import { parseFileMentionReferences } from "../shared/file-mention-reference.js";
import {
  activeOrchestrator, ORCHESTRATOR_MESSAGE_CHARS, ORCHESTRATOR_THRESHOLD, type LeaveReason, type MisfitReason, type ModelPick, type RaiseReason,
} from "../shared/orchestrator.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { redactForLLM } from "../audit/dlp-filter.js";
import { createLogger } from "../lib/logger.js";
import { runWithCeiling } from "../tools/executor-ceiling.js";
import type { ConversationLoop } from "./conversation-loop.js";
import type { decide } from "./decision/decision-model.js";
import { chatRouteModelName, llmSettingsForRoute } from "./conversation-route.js";
import { MODEL_CALL_FUNCTION_IDS } from "./telemetry/model-call-ids.js";
import { contextBudgetForCurrentRuntime, currentRouteRefusesImageInput, type RouteRuntime } from "./turn/compaction.js";

const log = createLogger("orchestrator");

const SCOPE = "Judge the scope and how checkable the result is, never the topic: a task is not hard because it is about code, law or medicine.";
const EASY = {
  type: "boolean",
  instructions: "Is the task in `message` easy? Easy: one clear goal, few places to look at or change, and a result that is easy to check. "
    + `Not easy: several parts depend on each other, the cause is unknown, it needs a design choice, or a mistake would be costly. ${SCOPE} `
    + "When the message does not say enough to tell, it is not easy.",
} as const;
const HARDER = {
  type: "boolean",
  instructions: "`message` continues a conversation. Does it now ask for something hard? Hard: several parts depend on each other, the cause is "
    + `unknown, it needs a design choice, or a mistake would be costly. ${SCOPE} A short follow-up, thanks or a small correction is not hard.`,
} as const;
const WRONG = { type: "boolean", instructions: "Does the user say in `message` that the previous answer was wrong or did not work?" } as const;

interface TaskMessage {
  messageId: string;
  text: string;
  profile?: string;
  /** Another agent wrote it for a sub-agent: the judge gets the text alone. */
  isDelegated?: true;
  hasImages: boolean;
  /** The size of the request this message alone makes. Measured only when a pick needs it. */
  requestTokens: () => number;
  signal: AbortSignal;
}

/** All the judge gets: the message, the names of attached files, whether a project is open and the agent profile. Paths stay here. */
function judgeState(self: ConversationLoop, { text, profile, isDelegated }: TaskMessage): string {
  const files = new Set<string>();
  const named = (path: string) => {
    const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
    files.add(name);
    return name;
  };
  let message = text;
  for (const { start, end, reference } of parseFileMentionReferences(text).reverse()) {
    message = `${message.slice(0, start)}[File: ${named(reference.path)}]${message.slice(end)}`;
  }
  message = message.replace(/\[File #\d+ — path: ([^\n]*?)\](?=\s|\[|$)/g, (_marker, path: string) => `[File: ${named(path)}]`);
  if (self.deps.settingsService.get("privacy")?.piiRedactEnabled === true) message = redactForLLM(message).redacted;
  if (isDelegated) return JSON.stringify({ message: message.slice(0, ORCHESTRATOR_MESSAGE_CHARS) });
  return JSON.stringify({
    message: message.slice(0, ORCHESTRATOR_MESSAGE_CHARS),
    files: [...files],
    projectOpen: !self.sessionProjectIsDefault && self.sessionProjectRoot !== null,
    ...(profile ? { profile } : {}),
  });
}

function orchestratorOf(self: ConversationLoop) {
  const { settingsService } = self.deps;
  return activeOrchestrator(settingsService.get("orchestrator"), settingsService.get("decisionModels"));
}

type Judge = NonNullable<ReturnType<typeof orchestratorOf>>["judge"];
const judgeName = ({ ref, runsOnThisComputer }: Judge) => ({ model: ref.model, onThisComputer: runsOnThisComputer });

/** Whether this conversation runs on the easy model by the orchestrator's choice, so it may still move up. */
export const mayMoveUp = ({ modelPick: pick, conversationRoute }: ConversationLoop): boolean =>
  conversationRoute !== undefined && pick?.first?.reason === "easy" && !pick.pinned && (!pick.raised || pick.raised.held !== undefined);

/** Whether the person or a newer event took the conversation over while a model was asked. */
function unchangedSince(self: ConversationLoop): () => boolean {
  const { sessionEpoch, modelPick } = self;
  return () => self.sessionEpoch === sessionEpoch && self.modelPick === modelPick;
}

/** The route a conversation would run on, as its limits are read. */
const runtimeOn = ({ deps }: ConversationLoop, route: ChatRouteRef | undefined): RouteRuntime => {
  const { activeChatRuntime } = llmSettingsForRoute(deps.settingsService, route);
  return {
    deps, conversationRoute: route, lastReportedSubscriptionContextWindow: null,
    provider: activeChatRuntime?.kind === "subscription" ? { subscriptionRuntime: activeChatRuntime } : null,
  };
};

/** Why the model of a route cannot take this message at all, if it cannot. */
function misfitOf(self: ConversationLoop, route: ChatRouteRef | undefined, { hasImages, requestTokens }: TaskMessage): MisfitReason | undefined {
  const runtime = runtimeOn(self, route);
  if (hasImages && currentRouteRefusesImageInput(runtime)) return "attachment";
  return requestTokens() > contextBudgetForCurrentRuntime(runtime).preflight ? "too-long" : undefined;
}

/**
 * Settles the model for a message the person just sent, if this conversation is one to pick for: its first message, and later ones while
 * it runs on the easy model. A message the easy model cannot take goes to the hard one without a question. Undefined, without any work,
 * in every other case. The promise settles within the limit, never rejects, and has moved the conversation when it settles, so the turn
 * must not read its model before.
 */
export function judgeTask(self: ConversationLoop, isFirstMessage: boolean, message: TaskMessage): Promise<void> | undefined {
  const orchestrator = orchestratorOf(self);
  if (isFirstMessage) {
    const { modelPick: replaced, conversationRoute } = self;
    if (replaced?.pinned || (!replaced && (!orchestrator || conversationRoute))) return undefined;
    return quietly(startOver(self, message.signal).then((ready) => ready && orchestrator
      ? pickFirst(self, orchestrator.easy, orchestrator.judge, message) : undefined));
  }
  if (!mayMoveUp(self)) return undefined;
  const misfit = misfitOf(self, self.conversationRoute, message);
  if (misfit && !misfitOf(self, undefined, message)) return quietly(leaveEasy(self, message.messageId, misfit, message.signal).then(() => undefined));
  return orchestrator?.raise ? quietly(judgeLater(self, orchestrator.judge, message)) : undefined;
}

/**
 * Settles the model of a sub-agent before its first request, by the text its parent wrote. Asked once: a continued sub-agent keeps its
 * model. Text that may carry outside content goes to a service only with the agreement for tool results.
 */
export function judgeDelegated(self: ConversationLoop, fromOutside: boolean, message: TaskMessage): Promise<void> | undefined {
  const orchestrator = orchestratorOf(self);
  if (!orchestrator || self.modelPick || self.conversationRoute) return undefined;
  const { easy, judge } = orchestrator;
  if (!fromOutside || mayReceiveContent(judge, "tool-results")) return quietly(pickFirst(self, easy, judge, message));
  const model = chatRouteModelName(self.deps.settingsService, undefined);
  return quietly(self.applyModelPick({ first: { reason: "outside-text", messageId: message.messageId, model } }));
}

/** The message a pick was made for was replaced: the pick goes, and with it the easy model. False when the hard one cannot be used. */
async function startOver(self: ConversationLoop, signal: AbortSignal): Promise<boolean> {
  if (!self.modelPick) return true;
  if (!self.conversationRoute) {
    await self.applyModelPick(undefined);
    return true;
  }
  const provider = await turnLimit(signal)(self.usableProvider(undefined));
  if (!provider) return false;
  await self.applyModelPick(undefined, { route: undefined, provider });
  return true;
}

const NO_IMAGES = /(?:does not|doesn't|cannot|not) (?:support|accept|take)[^.]{0,40}(?:image|\bvision)|(?:image|\bvision)[^.]{0,40}not supported|missing data required for image input/i;
/** Ollama says so with a server error, which is not worth another try. */
export const refusesImages = (text: string): boolean => NO_IMAGES.test(text);
const NO_MODEL = /\bmodel:? (?:\S+ ){0,2}(?:not found|does not exist|not loaded)|\b(?:unknown|no such) model\b/i;

/** Why a failed first request means that the easy model cannot answer this turn. Undefined for a declined answer and for a request that
 * would be refused anywhere: those stay errors. */
export function reasonToLeave(
  { classification, providerError }: { classification: string; providerError: { statusCode?: number; messagePreview: string } },
  { unreachable, triesUsedUp, fellBack }: { unreachable: boolean; triesUsedUp: boolean; fellBack: boolean },
): LeaveReason | undefined {
  const { statusCode, messagePreview } = providerError;
  if (classification === "refusal") return undefined;
  // The answer is that of the person's fallback chain, which is asked once the easy model used up its tries.
  if (fellBack) return "easy-busy";
  if (unreachable) return "easy-unavailable";
  if (refusesImages(messagePreview)) return "attachment";
  if (statusCode === 401 || statusCode === 403) return "easy-refused";
  if (statusCode === 404 || NO_MODEL.test(messagePreview)) return "easy-missing";
  if (triesUsedUp) return "easy-busy";
  if (statusCode !== undefined) return undefined;
  return classification === "api-key" ? "easy-refused" : classification === "model" ? "easy-missing"
    : classification === "network" ? "easy-unavailable" : undefined;
}

/** Moves up at once because the easy model cannot serve, whatever the switch for stuck conversations says. Only for a turn that has
 * not had an answer yet. False when the conversation has to stay where it is. */
export async function leaveEasy(
  self: ConversationLoop, messageId: string, reason: LeaveReason, signal: AbortSignal,
): Promise<boolean> {
  if (!mayMoveUp(self)) return false;
  const unchanged = unchangedSince(self);
  const provider = await turnLimit(signal)(self.usableProvider(undefined));
  if (!provider || signal.aborted || !unchanged()) return false;
  await moveUp(self, provider, { reason, messageId });
  return true;
}

const quietly = (work: Promise<void>): Promise<void> => work.catch((error: unknown) => {
  log.warn({ err: error }, "the orchestrator could not finish; the conversation keeps its model");
});

/** What `work` gives within one limit counted from now, whatever ran before it; undefined when it takes longer. */
function turnLimit(signal: AbortSignal): <T>(work: Promise<T>) => Promise<T | undefined> {
  const endsAt = performance.now() + TOOL_TIMEOUT_POLICY.orchestratorMs;
  return async (work) => {
    const outcome = await runWithCeiling(() => work, Math.max(1, endsAt - performance.now()), signal, "orchestrator");
    return outcome.ok ? outcome.value : undefined;
  };
}

const PAUSE_AFTER_TIMEOUTS = 2;
const PAUSE_MS = 5 * 60_000;
/** Shorter than local servers commonly keep an unused model loaded. */
const WAKE_EVERY_MS = 4 * 60_000;
/** Of each judge since Ave started. */
const judges = new Map<string, { timeouts: number; pausedUntil: number; wokenAt: number }>();
function stateOf({ ref }: Pick<DecisionModelEntry, "ref">) {
  const key = JSON.stringify([ref.vendor, ref.model, ref.route]);
  const state = judges.get(key) ?? { timeouts: 0, pausedUntil: 0, wokenAt: -Infinity };
  judges.set(key, state);
  return state;
}

/** A judge that keeps missing the limit is left alone for a while, so it does not cost a second of every first message. */
const askJudge: typeof decide = async (deps, judge, request) => {
  const state = stateOf(judge);
  if (state.pausedUntil > Date.now()) return { kind: "failed", reason: "timeout" };
  const { decide } = await import("./decision/decision-model.js");
  const outcome = await decide(deps, judge, request);
  if (outcome.kind === "failed" && outcome.reason === "cancelled") return outcome;
  state.timeouts = outcome.kind === "failed" && outcome.reason === "timeout" ? state.timeouts + 1 : 0;
  if (state.timeouts >= PAUSE_AFTER_TIMEOUTS) state.pausedUntil = Date.now() + PAUSE_MS;
  return outcome;
};

/** After a test question was answered in time, a paused judge is asked again. */
export function resumeJudge(judge: Pick<DecisionModelEntry, "ref">): void {
  Object.assign(stateOf(judge), { timeouts: 0, pausedUntil: 0 });
}

/** Has a judge on this computer load its model while the person is still writing. It gets the fixed test question. A judge elsewhere is
 * never asked here. */
export async function wakeLocalJudge(deps: Parameters<typeof decide>[0]): Promise<void> {
  const judge = activeOrchestrator(deps.settingsService.get("orchestrator"), deps.settingsService.get("decisionModels"))?.judge;
  if (!judge?.runsOnThisComputer) return;
  const state = stateOf(judge);
  if (Date.now() - state.wokenAt < WAKE_EVERY_MS) return;
  state.wokenAt = Date.now();
  const { askTestQuestion } = await import("./decision/decision-model.js");
  const outcome = await askTestQuestion(deps, judge);
  if (outcome.kind === "answers" && outcome.latencyMs <= TOOL_TIMEOUT_POLICY.orchestratorMs) resumeJudge(judge);
}

async function pickFirst(self: ConversationLoop, easy: ChatRouteRef, judge: Judge, message: TaskMessage): Promise<void> {
  const unchanged = unchangedSince(self);
  const misfit = misfitOf(self, easy, message);
  if (misfit) {
    const model = chatRouteModelName(self.deps.settingsService, undefined);
    return self.applyModelPick({ first: { reason: misfit, messageId: message.messageId, model } });
  }
  const limit = turnLimit(message.signal);
  // Prepared beside the question, so a yes does not wait for it afterwards.
  const prepared = self.usableProvider(easy).catch(() => null);
  const outcome = await askJudge(self.deps, judge, {
    state: judgeState(self, message), questions: { easy: EASY }, timeoutMs: TOOL_TIMEOUT_POLICY.orchestratorMs, signal: message.signal,
    functionId: MODEL_CALL_FUNCTION_IDS.orchestrator,
  });
  const isEasy = outcome.kind === "answers" && outcome.answers.easy.probability >= ORCHESTRATOR_THRESHOLD;
  const provider = isEasy ? await limit(prepared) : null;
  if (message.signal.aborted || !unchanged()) return;
  const { messageId } = message;
  const { settingsService } = self.deps;
  const hard = chatRouteModelName(settingsService, undefined);
  if (outcome.kind !== "answers") {
    log.info({ reason: outcome.reason }, "the judge gave no answer; using the model for hard tasks");
    await self.applyModelPick({ first: { reason: "judge-failed", messageId, model: hard, judge: judgeName(judge) } });
    return;
  }
  const basis = { messageId, probability: outcome.answers.easy.probability, latencyMs: outcome.latencyMs, judge: judgeName(judge) };
  if (!isEasy) await self.applyModelPick({ first: { ...basis, reason: "hard", model: hard } });
  else if (!provider) await self.applyModelPick({ first: { ...basis, reason: "easy-unavailable", model: hard } });
  else await self.applyModelPick({ first: { ...basis, reason: "easy", model: chatRouteModelName(settingsService, easy) } }, { route: easy, provider });
}

/** Up only. A judge that fails here changes nothing and does not use up the one move. */
async function judgeLater(self: ConversationLoop, judge: Judge, message: TaskMessage): Promise<void> {
  const unchanged = unchangedSince(self);
  const limit = turnLimit(message.signal);
  const prepared = self.usableProvider(undefined).catch(() => null);
  const outcome = await askJudge(self.deps, judge, {
    state: judgeState(self, message), questions: { wrong: WRONG, harder: HARDER }, timeoutMs: TOOL_TIMEOUT_POLICY.orchestratorMs,
    signal: message.signal, functionId: MODEL_CALL_FUNCTION_IDS.orchestrator,
  });
  if (outcome.kind !== "answers") return;
  const { wrong, harder } = outcome.answers;
  const isWrong = wrong.probability >= ORCHESTRATOR_THRESHOLD;
  if (!isWrong && harder.probability < ORCHESTRATOR_THRESHOLD) return;
  const provider = await limit(prepared);
  // Not known in time: this turn stays where it is, and the next message is judged again.
  if (provider === undefined || message.signal.aborted || !unchanged()) return;
  await moveUp(self, provider, {
    reason: isWrong ? "answer-was-wrong" : "harder-message",
    messageId: message.messageId,
    probability: isWrong ? wrong.probability : harder.probability,
    latencyMs: outcome.latencyMs,
    judge: judgeName(judge),
  });
}

/** Moves to the hard model at once before a turn's first request, else from the next turn on. Without a provider for it, it says so. */
async function moveUp(
  self: ConversationLoop, provider: Awaited<ReturnType<ConversationLoop["usableProvider"]>>, basis: Omit<NonNullable<ModelPick["raised"]>, "model" | "held">,
  nextTurn = false,
): Promise<void> {
  const { settingsService } = self.deps;
  const model = chatRouteModelName(settingsService, undefined);
  if (!provider) {
    await self.applyModelPick({ ...self.modelPick, raised: { ...basis, model, held: chatRouteModelName(settingsService, self.conversationRoute) } });
    return;
  }
  const pick = { ...self.modelPick, raised: { ...basis, model } };
  await self.applyModelPick(pick, nextTurn ? { route: undefined } : { route: undefined, provider });
}

interface ToolOutcome { readonly is_error?: boolean; readonly hostRefused?: boolean }

/** Counts the signs of being stuck within one turn. No model is asked. */
export interface StuckWatch {
  toolResults(calls: readonly { name: string; input: unknown }[], results: readonly (ToolOutcome | undefined)[]): void;
  progressNote(): void;
}

/** Undefined unless this turn runs on the easy model and may still move up. */
export function watchForStuck(self: ConversationLoop, messageId: string): StuckWatch | undefined {
  if (!orchestratorOf(self)?.raise || !mayMoveUp(self)) return undefined;
  let failedInARow = 0;
  let notes = 0;
  let moved = false;
  const failedInputs = new Set<string>();
  const raise = (reason: RaiseReason) => {
    if (moved) return;
    moved = true;
    const unchanged = unchangedSince(self);
    void quietly(self.usableProvider(undefined).then((provider) =>
      unchanged() ? moveUp(self, provider, { reason, messageId }, true) : undefined));
  };
  return {
    toolResults(calls, results) {
      calls.forEach(({ name, input }, index) => {
        const result = results[index];
        // A refusal is the host's or the person's answer, not a sign that the model is stuck.
        if (!result || result.hostRefused) return;
        if (!result.is_error) {
          failedInARow = 0;
          return;
        }
        failedInARow += 1;
        const key = JSON.stringify([name, input]);
        if (failedInARow >= 3) raise("tools-failed");
        else if (failedInputs.has(key)) raise("same-input-failed");
        failedInputs.add(key);
      });
    },
    progressNote() {
      notes += 1;
      if (notes >= 2) raise("long-turn");
    },
  };
}
