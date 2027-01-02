import { commandRouteBackendDetail, commandRouteLabel } from "../../../shared/shell-execution-environment.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { requestTerminalAt } from "../utils/app-shell-requests.js";
import { Ban, CircleX } from "lucide-react";
import { cn } from "../../../lib/utils.js";
import { formatDuration } from "../../../lib/turn-summary-format.js";
import { useTranslation } from "../../../i18n/react.js";
import { type TranscriptControl, type TranscriptView, useExpansion } from "../state/transcript-view.js";
import { KeptDetails } from "./KeptDetails.js";
import type { EgressDecisionBasis } from "../../../permissions/egress-observation.js";
import { TOOL_TIMEOUT_POLICY } from "../../../shared/tool-timeout-policy.js";
import { isEgressGrantScope, type EgressGrantScope } from "../../../shared/egress-grant-scopes.js";
import {
  OBSERVATION_LIMITS,
  TERMINAL_OBSERVATION_LIMITS,
  type AgentObservationEvent,
  type ObservationBinding,
  type TerminalObservedCommand,
  type TerminalObservationEvent,
  type TerminalObservationDecision,
} from "../../../shared/agent-observation.js";

const EGRESS_BASIS_KEYS: Readonly<Record<EgressDecisionBasis, string>> = {
  "extension-allowlist": "terminalObservation.basis.extensionAllowlist",
  grant: "terminalObservation.basis.grant",
  rule: "terminalObservation.basis.rule",
  prompt: "terminalObservation.basis.prompt",
  policy: "terminalObservation.basis.policy",
  sandbox: "terminalObservation.basis.sandbox",
};
const EGRESS_SCOPE_KEYS: Readonly<Record<EgressGrantScope, string>> = {
  once: "terminalObservation.scope.once",
  session: "terminalObservation.scope.session",
  project: "terminalObservation.scope.project",
  always: "terminalObservation.scope.always",
};

function decisionMessageKeys(decision: TerminalObservationDecision): { basis: string; scope: string } {
  if (!Object.hasOwn(EGRESS_BASIS_KEYS, decision.basis)
    || decision.scope !== null && !isEgressGrantScope(decision.scope)) {
    throw new Error("Invalid terminal egress decision.");
  }
  return { basis: EGRESS_BASIS_KEYS[decision.basis],
    scope: decision.scope === null ? "terminalObservation.scope.none" : EGRESS_SCOPE_KEYS[decision.scope] };
};

type ObservationError = "unavailable" | "resync-required";
interface TerminalObservationView {
  sessionId: string;
  binding: ObservationBinding;
  seq: number;
  commands: TerminalObservedCommand[];
  error?: ObservationError;
}

/** A command's state and time at the right end of its row: the one place that shows them. */
function CommandProgress({ status, label, ms }: { status: TerminalObservedCommand["status"]; label: string; ms: number | undefined }) {
  const { locale } = useTranslation();
  const running = status === "running";
  const failed = status === "failed";
  const unfinished = status === "cancelled" || status === "interrupted";
  return <>
    <span data-testid="terminal-observation-status" className={cn("flex shrink-0 items-center gap-1 rounded",
      running ? "text-agent" : "text-muted-foreground",
      failed && "bg-destructive-wash px-1.5 text-foreground [&>svg]:text-destructive-fill",
      unfinished && "bg-warning-wash px-1.5 text-foreground [&>svg]:text-warning-fill")}>
      {running ? <span aria-hidden="true" className="ave-working-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
        : failed ? <CircleX aria-hidden="true" className="h-3 w-3 shrink-0" />
          : unfinished ? <Ban aria-hidden="true" className="h-3 w-3 shrink-0" /> : null}
      {label}
    </span>
    {ms === undefined ? null : <span className="shrink-0 tabular-nums text-muted-foreground" data-testid="terminal-observation-duration"
      // A tick every second is not something to read aloud.
      aria-hidden={running || undefined}>
      {formatDuration(running ? Math.floor(ms / 1_000) * 1_000 : ms, locale)}
    </span>}
  </>;
}

/** One authenticated subscription per visible conversation transcript. `retryKey` changes as the conversation moves on (its transcript grows). A subscription main refused because no window hosts the
 * conversation yet (a pane chat restored before its first turn) shows nothing, not an error, and is tried again on the next change. */
export function useTerminalObservation(sessionId: string | undefined, observe: boolean, retryKey: number = 0) {
  const [view, setView] = useState<TerminalObservationView | null>(null);
  const [subscriptionError, setSubscriptionError] = useState<{ sessionId: string; code: ObservationError } | null>(null);
  // The conversation main last refused as not hosted; a ref, so recording or clearing it never resubscribes by itself.
  const notHosted = useRef<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const acknowledged = useRef("");
  const activeBinding = useRef<ObservationBinding | undefined>(undefined);
  const rebound = useRef(false);

  useEffect(() => {
    setView(null);
    setSubscriptionError(null);
    notHosted.current = null;
    acknowledged.current = "";
    rebound.current = false;
  }, [sessionId]);

  // Retry only while main refuses this conversation as not hosted, so transcript growth never tears a hosted subscription down.
  useEffect(() => {
    if (sessionId !== undefined && notHosted.current === sessionId) {
      rebound.current = false;
      setRetryToken((token) => token + 1);
    }
  }, [retryKey, sessionId]);

  useEffect(() => {
    if (!sessionId || !observe) {
      rebound.current = false;
      return;
    }
    const preview = window.ave.preview;
    let disposed = false;
    let binding: ObservationBinding | undefined;
    let lastSeq = 0;
    let pending: TerminalObservationEvent[] = [];
    const fail = (code: ObservationError = "unavailable"): void => {
      if (disposed) return;
      setSubscriptionError({ sessionId, code });
      setView((previous) => previous?.sessionId === sessionId ? { ...previous, commands: [], error: code } : previous);
    };
    const release = (owner: ObservationBinding): void => {
      void preview.acknowledgeObservation({ action: "release", ...owner }).then((result) => {
        if (!result.ok && result.error !== "unauthorized") {
          if (disposed) console.error("Terminal observation release failed.");
          else fail();
        }
      }, () => {
        if (disposed) console.error("Terminal observation release failed.");
        else fail();
      });
    };
    const accept = (events: readonly TerminalObservationEvent[]): void => {
      if (!binding || disposed || activeBinding.current !== binding) return;
      for (const event of events) {
        if (event.target.id !== binding.targetId || event.sessionId !== sessionId || event.seq <= lastSeq) continue;
        lastSeq = event.seq;
        if (event.kind === "snapshot") {
          setSubscriptionError(null);
          const commands = event.after.commands.slice(-TERMINAL_OBSERVATION_LIMITS.maxCommands);
          setView({ sessionId, binding, seq: event.seq, commands });
        } else {
          const error = event.after.code === "resync-required" ? "resync-required" : "unavailable";
          setView({ sessionId, binding, seq: event.seq, commands: [], error });
        }
      }
    };
    const stop = preview.onAgentObservation((events: AgentObservationEvent[]) => {
      if (disposed) return;
      const terminal = events.filter((event): event is TerminalObservationEvent =>
        event.source === "terminal" && event.actor === "agent" && event.sessionId === sessionId);
      if (binding) { accept(terminal); return; }
      for (const event of terminal) {
        const earlier = pending.find((value) => value.target.id === event.target.id);
        if (earlier && earlier.seq >= event.seq) continue;
        pending = pending.filter((value) => value.target.id !== event.target.id);
        pending.push(event);
        if (pending.length > OBSERVATION_LIMITS.maxViews
          || new TextEncoder().encode(JSON.stringify(pending)).byteLength > OBSERVATION_LIMITS.maxQueuedElementBytes) {
          pending = [];
          fail("resync-required");
          return;
        }
      }
    });
    void preview.acknowledgeObservation({ action: "subscribe-terminal", sessionId }).then((result) => {
      if (!result.ok && result.error === "unauthorized") {
        if (!disposed) notHosted.current = sessionId;
        return;
      }
      if (!result.ok || !result.observation || result.observation.sessionId !== sessionId) { fail(); return; }
      if (!disposed) notHosted.current = null;
      if (disposed) { release(result.observation); return; }
      const owner = result.observation;
      binding = owner;
      activeBinding.current = owner;
      lastSeq = owner.seq;
      accept(pending);
      pending = [];
    }, () => fail());
    return () => {
      disposed = true;
      stop();
      pending = [];
      if (activeBinding.current === binding) activeBinding.current = undefined;
      if (binding) release(binding);
    };
  }, [sessionId, observe, retryToken]);

  const current = view?.sessionId === sessionId ? view : null;
  const error = current?.error ?? (subscriptionError && subscriptionError.sessionId === sessionId ? subscriptionError.code : undefined);
  const commands = useMemo(() => current?.commands ?? [], [current?.commands]);

  useEffect(() => {
    if (!current || activeBinding.current !== current.binding) return;
    const key = `${current.binding.targetId}:${current.seq}`;
    if (acknowledged.current === key) return;
    acknowledged.current = key;
    const fail = (): void => {
      if (activeBinding.current !== current.binding) return;
      setView((previous) => previous?.binding === current.binding && previous.seq === current.seq
        ? { ...previous, commands: [], error: "unavailable" } : previous);
    };
    void window.ave.preview.acknowledgeObservation({ action: "rendered", targetId: current.binding.targetId,
      sessionId: current.sessionId, seq: current.seq }).then((result) => {
      if (activeBinding.current !== current.binding) return;
      if (result.ok) {
        rebound.current = false;
      } else if (result.error === "unauthorized") {
        // Main retired this binding. Recheck the conversation through a fresh subscription.
        activeBinding.current = undefined;
        setView((previous) => previous?.binding === current.binding ? null : previous);
        if (rebound.current) notHosted.current = current.sessionId;
        else {
          rebound.current = true;
          setRetryToken((token) => token + 1);
        }
      } else {
        fail();
      }
    }, fail);
  }, [current]);

  return useMemo(() => ({ sessionId, commands, error }), [sessionId, commands, error]);
}

/** A one-second clock local to the command list, so a running command's elapsed time never re-renders the whole transcript. */
function useRunningClock(runningId: string | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (runningId === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [runningId]);
  return now;
}

export type TerminalObservationState = ReturnType<typeof useTerminalObservation>;

export type ObservedTool = { toolUseId: string; name: string; status: string };

/** A running shell call whose commands have not arrived yet: {@link TerminalObservationPending} holds their place. */
export function awaitsObservation({ sessionId, error, commands }: TerminalObservationState, tool: ObservedTool): boolean {
  return sessionId !== undefined && error === undefined && tool.status === "running" && (tool.name === "bash" || tool.name === "powershell")
    && !commands.some((command) => command.toolUseId === tool.toolUseId);
}

/**
 * The place of a shell call's commands before its first observation arrives: the same box as one running command, so the
 * section's coming moves nothing. It says nothing to a screen reader; the tool row above already says the call is running.
 */
export function TerminalObservationPending({ command, startedAt }: { command: string; startedAt?: number }) {
  const { t } = useTranslation();
  const now = useRunningClock(command);
  return (
    <section className="my-2 min-w-0 shrink-0 rounded border px-3 py-1" data-testid="terminal-observation-pending" aria-hidden="true">
      <span className="invisible mt-1 inline-block rounded px-1.5 py-0.5 text-dense font-medium">{t("terminalObservation.isolatedLabel")}</span>
      <div className="flex flex-wrap items-center gap-2 py-1 text-dense">
        <span className="text-muted-foreground">›</span>
        <span className="min-w-0 flex-1 truncate font-mono">{command}</span>
        <CommandProgress status="running" label={t("terminalObservation.status.running")} ms={startedAt === undefined ? undefined : now - startedAt} />
        <span className="invisible flex w-full min-w-0 gap-2 pl-3 text-tiny">.</span>
      </div>
    </section>
  );
}

/** Read-only command presentation; callers select commands by their authenticated tool identity. */
function commandStatusKey(command: TerminalObservedCommand): string {
  return command.cleanupUnverified ? "terminalObservation.stopUnconfirmed"
    : command.status === "running" && command.backgroundShellId ? "terminalObservation.backgroundRunning"
      : `terminalObservation.status.${command.status}`;
}

/**
 * The commands that still show while their turn's work is folded: all but the ones that finished well. One whose details the
 * person had open when it would have folded stays until the work row is opened or closed again.
 */
function useUnfoldedCommands(commands: TerminalObservedCommand[], folded: boolean, view: TranscriptView | undefined): TerminalObservedCommand[] {
  const folding = folded ? commands.filter((command) => command.status === "completed" && !command.cleanupUnverified) : [];
  const keep = (before?: ReadonlyMap<string, boolean>) => new Map(folding.map(({ id }) =>
    [id, before?.get(id) ?? view?.folds.get(`command:${id}`) === true]));
  const [kept, setKept] = useState<ReadonlyMap<string, boolean>>(() => keep());
  if (kept.size !== folding.length || folding.some(({ id }) => !kept.has(id))) setKept(keep(kept));
  return folding.length === 0 ? commands : commands.filter((command) => !folding.includes(command) || kept.get(command.id) === true);
}

/** A settled or running turn's commands, folding with that turn's work row: both read the one open state of `work`. */
export function WorkTerminalCommands({ work, streaming, forceOpen, ...rest }: Parameters<typeof TerminalObservationCommands>[0] & {
  work: TranscriptControl; streaming: boolean; forceOpen: boolean;
}) {
  const { open } = useExpansion(work, streaming);
  return <TerminalObservationCommands {...rest} folded={!open && !forceOpen} />;
}

export function TerminalObservationCommands({ observation, commands: all = observation.commands, view, folded = false }: {
  observation: TerminalObservationState; commands?: TerminalObservedCommand[]; view?: TranscriptView; folded?: boolean;
}) {
  const commands = useUnfoldedCommands(all, folded, view);
  const { t } = useTranslation();
  const { sessionId, error } = observation;
  const running = commands.findLast((command) => command.status === "running");
  const now = useRunningClock(running?.id);
  if (!sessionId || (commands.length === 0 && !error)) return null;
  return (
    <section className="my-2 min-w-0 shrink-0 rounded border px-3 py-1" data-testid="terminal-observation-content"
      aria-label={t("terminalObservation.title")}>
      {error ? <div role="alert" data-testid="terminal-observation-error" className="my-1 rounded-md bg-destructive-wash px-2.5 py-1.5 text-dense font-medium text-foreground">
        {t(error === "resync-required" ? "terminalObservation.resyncRequired" : "terminalObservation.error")}
      </div>
        // Reversed, so a long list stands at its newest command.
        : <div className="flex max-h-44 flex-col-reverse overflow-y-auto"><ol data-testid="terminal-observation-commands">
        {commands.map((command) => <li key={command.id} className="min-w-0 border-b last:border-b-0">
          <span className={cn("mt-1 inline-block rounded px-1.5 py-0.5 text-dense font-medium", command.sandbox.mode === "unconfined" ? "bg-primary/(--opacity-subtle) text-primary" : "bg-agent/(--opacity-subtle) text-agent")}
            title={command.route ? commandRouteBackendDetail(command.route, t) : undefined}
            data-testid={command.sandbox.mode === "unconfined" ? "terminal-approved-host-identity" : "terminal-isolated-identity"}>
            {command.route
              ? commandRouteLabel(command.route, t)
              : t(command.sandbox.mode === "unconfined" ? "terminalObservation.approvedHostLabel" : "terminalObservation.isolatedLabel")}
          </span>
          {command.status === "running" && command.backgroundShellId && window.aveApi?.shellTasks
            ? <ObservedShellStop sessionId={sessionId} shellId={command.backgroundShellId} /> : null}
          {command.canPrefill && command.status !== "running" ? <button
            type="button"
            className="ml-2 rounded px-1.5 py-0.5 text-dense text-primary hover:bg-muted"
            onClick={(event) => {
              if (event.nativeEvent.isTrusted) requestTerminalAt({ dir: command.cwd, command: command.command });
            }}
          >{t("terminalObservation.openInTerminal")}</button> : null}
          <KeptDetails view={view} foldKey={`command:${command.id}`} className="group py-1" data-testid="terminal-observation-command-row" data-command-id={command.id}>
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-dense marker:hidden">
              <span aria-hidden="true" className="text-muted-foreground">›</span>
              <span className="min-w-0 flex-1 truncate font-mono" title={command.command}>{command.command}</span>
              {command.outputAvailability === "withheld-user-input"
                ? <span className="shrink-0 text-muted-foreground" data-testid="terminal-observation-withheld-marker">{t("terminalObservation.outputWithheldShort")}</span> : null}
              {command.status === "not-run" ? null
                : <CommandProgress status={command.status} label={t(commandStatusKey(command))} ms={command.status === "running" ? now - command.startedAt : command.durationMs} />}
              <span className="flex w-full min-w-0 gap-2 pl-3 text-tiny text-muted-foreground">
                <span className="min-w-0 flex-1 truncate font-mono" title={command.cwd} data-testid="terminal-observation-cwd">{command.cwd}</span>
                {command.timedOut
                  ? <span>{t("terminalObservation.timedOut")}</span>
                  : command.signal
                    ? <span>{t("terminalObservation.signal", { signal: command.signal })}</span>
                    : (command.status !== "running" || command.route === undefined) && command.route?.kind !== "not-run"
                      ? <span>{t("terminalObservation.exitCode", { code: command.exitCode === null ? t("terminalObservation.unknown") : command.exitCode })}</span>
                      : null}
              </span>
              {command.nextCwd ? <span className="w-full break-all pl-3 font-mono text-tiny text-muted-foreground" data-testid="terminal-observation-next-cwd">
                {t("terminalObservation.nextCwd", { cwd: command.nextCwd })}
              </span> : null}
            </summary>
            <div className="space-y-1 pb-1 pl-3 text-tiny text-muted-foreground">
              <div className="flex flex-wrap gap-x-2 gap-y-0.5">
                {command.route === undefined ? <span>{t(`terminalObservation.sandbox.${command.sandbox.mode}`)}</span> : null}
                {command.outputAvailability === "on-completion" ? <span>{t("terminalObservation.outputOnCompletion")}</span> : null}
                {command.status === "running" && command.holdsHostGit ? <span>{t("terminalObservation.holdsHostGit")}</span> : null}
              </div>
              {command.route === undefined && command.sandbox.detail ? <div className="break-words">{command.sandbox.detail}</div> : null}
              {command.outputAvailability === "withheld-user-input"
                ? <p className="break-words" data-testid="terminal-observation-withheld">{t("terminalObservation.outputWithheldUserInput")}</p> : null}
              {command.outputTail ? <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/(--opacity-medium) p-1.5 font-mono text-tiny text-foreground"
                data-testid="terminal-observation-output">{command.outputTail}</pre> : null}
              {command.outputTruncated ? <p>{t("terminalObservation.outputTruncated")}</p> : null}
              {command.decisions.length > 0 ? <ul className="space-y-0.5" data-testid="terminal-observation-decisions">
                {command.decisions.map((decision, index) => {
                  const labels = decisionMessageKeys(decision);
                  return <li key={`${decision.ts}:${index}`} className="break-words">
                    {t(`terminalObservation.egress.${decision.decision}`)} · <span className="font-mono">{decision.host}{decision.port === null ? "" : `:${decision.port}`}</span>
                    {" · "}{t(decision.attribution === "terminal-session" ? "terminalObservation.terminalSessionScope" : "terminalObservation.commandScope")}
                    <div className="flex flex-wrap gap-x-2">
                      <span data-testid="terminal-observation-decision-basis">{t("terminalObservation.decisionBasis", { basis: t(labels.basis) })}</span>
                      <span data-testid="terminal-observation-decision-scope">{t("terminalObservation.decisionScope", { scope: t(labels.scope) })}</span>
                    </div>
                    {decision.unansweredHost ? <p>{t("terminalObservation.unanswered", { host: decision.unansweredHost })}</p>
                      : decision.unaskedHost ? <p>{t("terminalObservation.waitUsedUp", { host: decision.unaskedHost, minutes: TOOL_TIMEOUT_POLICY.commandQuestionWaitMs / 60_000 })}</p>
                      : decision.reason ? <p>{decision.reason}</p> : null}
                  </li>;
                })}
              </ul> : null}
            </div>
          </KeptDetails>
        </li>)}
      </ol></div>}
    </section>
  );
}

function ObservedShellStop({ sessionId, shellId }: { sessionId: string; shellId: string }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const handleStop = async () => {
    const tasks = window.aveApi?.shellTasks;
    if (!tasks || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await tasks.stop({ sessionId, shellId });
      if (result.ok) return;
    } catch {
      // The command card stays active while the host still owns the process.
    }
    setBusy(false);
    setFailed(true);
  };
  return <>
    <button type="button" disabled={busy} className="ml-2 rounded px-1.5 py-0.5 text-dense text-primary hover:bg-muted"
      onClick={() => void handleStop()}>{t("shellTasks.stop")}</button>
    {failed && <span role="alert" className="text-micro ave-mark-destructive">{t("shellTasks.unavailable")}</span>}
  </>;
}
