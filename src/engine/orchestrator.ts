// Picks the model of a conversation by its task. It decides which model answers and nothing else: no permission reads any of this.
import type { ChatRouteRef } from "../shared/chat-route.js";
import { parseFileMentionReferences } from "../shared/file-mention-reference.js";
import {
  activeOrchestrator, ORCHESTRATOR_MESSAGE_CHARS, ORCHESTRATOR_THRESHOLD, type ModelPick, type RaiseReason,
} from "../shared/orchestrator.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { redactForLLM } from "../audit/dlp-filter.js";
import { createLogger } from "../lib/logger.js";
import { runWithCeiling } from "../tools/executor-ceiling.js";
import type { ConversationLoop } from "./conversation-loop.js";
import { chatRouteModelName } from "./conversation-route.js";
import { MODEL_CALL_FUNCTION_IDS } from "./telemetry/model-call-ids.js";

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
  signal: AbortSignal;
}

/** All the judge gets: the message, the names of attached files, whether a project is open and the agent profile. Paths stay here. */
function judgeState(self: ConversationLoop, { text, profile }: TaskMessage): string {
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

const mayMoveUp = ({ modelPick: pick, conversationRoute }: ConversationLoop): boolean =>
  conversationRoute !== undefined && pick?.first?.reason === "easy" && !pick.pinned && (!pick.raised || pick.raised.held !== undefined);

/** Whether the person or a newer event took the conversation over while a model was asked. */
function unchangedSince(self: ConversationLoop): () => boolean {
  const { sessionEpoch, modelPick } = self;
  return () => self.sessionEpoch === sessionEpoch && self.modelPick === modelPick;
}

/**
 * Judges a message the person just sent, if this conversation is one to judge: its first message, and later ones while it runs on the
 * easy model. Undefined, without any work, in every other case. The promise settles within the limit, never rejects, and has moved the
 * conversation when it settles, so the turn must not read its model before.
 */
export function judgeTask(
  self: ConversationLoop, isFirstMessage: boolean, message: TaskMessage, onRaised: (from: string, to: string, reason: RaiseReason) => void,
): Promise<void> | undefined {
  const orchestrator = orchestratorOf(self);
  if (!orchestrator) return undefined;
  const { easy, judge, raise } = orchestrator;
  if (isFirstMessage) {
    if (self.conversationRoute || self.modelPick) return undefined;
    return quietly(pickFirst(self, easy, judge, message));
  }
  return raise && mayMoveUp(self) ? quietly(judgeLater(self, judge, message, onRaised)) : undefined;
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

async function pickFirst(self: ConversationLoop, easy: ChatRouteRef, judge: Judge, message: TaskMessage): Promise<void> {
  const unchanged = unchangedSince(self);
  const limit = turnLimit(message.signal);
  // Prepared beside the question, so a yes does not wait for it afterwards.
  const prepared = self.usableProvider(easy).catch(() => null);
  const { decide } = await import("./decision/decision-model.js");
  const outcome = await decide(self.deps, judge, {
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
async function judgeLater(
  self: ConversationLoop, judge: Judge, message: TaskMessage, onRaised: (from: string, to: string, reason: RaiseReason) => void,
): Promise<void> {
  const unchanged = unchangedSince(self);
  const limit = turnLimit(message.signal);
  const prepared = self.usableProvider(undefined).catch(() => null);
  const { decide } = await import("./decision/decision-model.js");
  const outcome = await decide(self.deps, judge, {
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
  }, onRaised);
}

/** Moves to the hard model at once before a turn's first request, else from the next turn on. Without a provider for it, it says so. */
async function moveUp(
  self: ConversationLoop, provider: Awaited<ReturnType<ConversationLoop["usableProvider"]>>, basis: Omit<NonNullable<ModelPick["raised"]>, "model" | "held">,
  onRaised: (from: string, to: string, reason: RaiseReason) => void, nextTurn = false,
): Promise<void> {
  const { settingsService } = self.deps;
  const from = chatRouteModelName(settingsService, self.conversationRoute);
  const model = chatRouteModelName(settingsService, undefined);
  if (!provider) {
    await self.applyModelPick({ ...self.modelPick, raised: { ...basis, model, held: from } });
    return;
  }
  const pick = { ...self.modelPick, raised: { ...basis, model } };
  await self.applyModelPick(pick, nextTurn ? { route: undefined } : { route: undefined, provider });
  onRaised(from, model, basis.reason);
}

interface ToolOutcome { readonly is_error?: boolean; readonly hostRefused?: boolean }

/** Counts the signs of being stuck within one turn. No model is asked. */
export interface StuckWatch {
  toolResults(calls: readonly { name: string; input: unknown }[], results: readonly (ToolOutcome | undefined)[]): void;
  progressNote(): void;
}

/** Undefined unless this turn runs on the easy model and may still move up. */
export function watchForStuck(
  self: ConversationLoop, messageId: string, onRaised: (from: string, to: string, reason: RaiseReason) => void,
): StuckWatch | undefined {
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
      unchanged() ? moveUp(self, provider, { reason, messageId }, onRaised, true) : undefined));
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
