import { EmptyState } from "../../../components/ui/empty-state.js";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ConversationShellTask, DesktopShellTasksApi, ShellTask, ShellTaskAction } from "../../../shared/shell-tasks.js";
import { commandRouteLabel } from "../../../shared/shell-execution-environment.js";
import type { AveApi } from "../types.js";
import type { ComposerHandle } from "./Composer.js";
import { matchesShortcut, useShortcutHint } from "../hooks/use-shortcuts.js";

interface ShellTasksPanelProps {
  api: Pick<AveApi, "chatListShellTasks" | "chatControlShellTask" | "shellTasks">;
  sessionId: string;
  composerRef: RefObject<ComposerHandle | null>;
}

type ShellTaskList = { sessionId: string } & (
  | { status: "ready" | "stale"; tasks: ShellTask[] }
  | { status: "failed" }
);
type LoadShellTaskOutput = (shellId: string) => Promise<string | undefined>;

export function useShellTasks({ api, sessionId, composerRef }: ShellTasksPanelProps) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ShellTaskList | null>(null);
  const [actionError, setActionError] = useState(false);
  const [working, setWorking] = useState(false);
  const currentSession = useRef(sessionId);
  const inflight = useRef(false);
  const generation = useRef(0);
  currentSession.current = sessionId;

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      generation.current += 1;
      setList(null);
    }
    setOpen(nextOpen);
  }, []);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const request = ++generation.current;
    const apply = (tasks: ShellTask[] | undefined) => {
      if (sessionId !== currentSession.current || request !== generation.current) return;
      setList((previous) => {
        if (tasks !== undefined) return { sessionId, status: "ready", tasks };
        if (previous?.sessionId === sessionId && previous.status !== "failed") {
          return previous.status === "stale" ? previous : { ...previous, status: "stale" };
        }
        return { sessionId, status: "failed" };
      });
    };
    try {
      apply(await api.chatListShellTasks(sessionId));
    } catch {
      apply(undefined);
    }
  }, [api, sessionId]);

  const handleAction = useCallback(async (action: ShellTaskAction, shellId?: string) => {
    if (inflight.current || !sessionId) return;
    const requestedSession = sessionId;
    inflight.current = true;
    setWorking(true);
    setActionError(false);
    setOpen(true);
    try {
      const result = await api.chatControlShellTask(requestedSession, action, shellId);
      if (requestedSession !== currentSession.current) return;
      setActionError(!result.ok);
      await refresh();
    } catch {
      if (requestedSession === currentSession.current) setActionError(true);
    } finally {
      inflight.current = false;
      setWorking(false);
    }
  }, [api, refresh, sessionId]);

  useEffect(() => {
    setList(null);
    setActionError(false);
    setOpen(false);
    generation.current += 1;
  }, [sessionId]);

  useEffect(() => {
    if (!open && !api.shellTasks) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      await refresh();
      if (!cancelled) timer = setTimeout(() => { void poll(); }, open ? 1000 : 3000);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api.shellTasks, open, refresh]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || !matchesShortcut("composer.backgroundCommand", event) ||
          event.target !== composerRef.current?.textarea()) return;
      event.preventDefault();
      void handleAction("background");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [composerRef, handleAction]);

  const loadOutput = useCallback<LoadShellTaskOutput>(async (shellId) =>
    (await api.chatListShellTasks(sessionId, shellId)).find((task) => task.shellId === shellId)?.output, [api, sessionId]);
  return { open, handleOpenChange, list: list?.sessionId === sessionId ? list : null, actionError, working, handleAction, refresh, loadOutput };
}

export function ShellTasksScope({ api, sessionId, open, tasks, working, handleAction, refresh, loadOutput }: {
  api: DesktopShellTasksApi; sessionId: string; open: boolean; tasks: ShellTask[];
} & Pick<ReturnType<typeof useShellTasks>, "working" | "handleAction" | "refresh" | "loadOutput">) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const [allTasks, setAllTasks] = useState<ConversationShellTask[]>([]);
  const [listFailed, setListFailed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const loadAllOutput = useCallback<LoadShellTaskOutput>(async (shellId) =>
    (await api.list(shellId)).find((task) => task.shellId === shellId)?.output, [api]);
  useEffect(() => {
    if (!open || !all) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api.list();
        if (closed) return;
        setAllTasks(next);
        setListFailed(false);
      } catch {
        if (closed) return;
        setListFailed(true);
      }
      timer = setTimeout(() => { void poll(); }, 1000);
    };
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, [all, api, open]);
  const stop = async (target: Parameters<DesktopShellTasksApi["stop"]>[0]) => {
    setStopping(true);
    setActionFailed(false);
    try {
      const result = await api.stop(target);
      setActionFailed(!result.ok);
      await refresh();
    } catch {
      setActionFailed(true);
    } finally {
      setStopping(false);
    }
  };
  const visible = all ? allTasks : tasks;
  const grouped = new Map<string, ConversationShellTask[]>();
  for (const task of allTasks) {
    const rows = grouped.get(task.sessionId);
    if (rows) rows.push(task);
    else grouped.set(task.sessionId, [task]);
  }
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-1">
      <Button size="sm" variant="outline" aria-pressed={!all} onClick={() => setAll(false)}>{t("shellTasks.thisConversation")}</Button>
      <Button size="sm" variant="outline" aria-pressed={all} onClick={() => setAll(true)}>{t("shellTasks.allConversations")}</Button>
      {visible.some((task) => task.canStop) && <Button size="sm" variant="outline" disabled={stopping || working}
        onClick={() => void stop(all ? "all" : { sessionId })}>{t("shellTasks.stopAll")}</Button>}
    </div>
    {actionFailed && <p role="alert" className="text-destructive">{t("shellTasks.unavailable")}</p>}
    {all && listFailed && <p role="alert" className="text-destructive">{t("shellTasks.listFailed")}</p>}
    {!all || grouped.size === 0
      ? <ShellTaskCommands tasks={visible} working={working || stopping} handleAction={handleAction} loadOutput={all ? loadAllOutput : loadOutput} />
      : [...grouped].map(([owner, rows]) => <section key={owner} className="space-y-1">
        <h3 className="truncate text-micro font-medium">{rows[0]?.conversationTitle ?? t("shellTasks.untitledConversation")}</h3>
        <ShellTaskCommands tasks={rows} working={stopping} handleAction={async (_action, shellId) => stop({ sessionId: owner, shellId })}
          loadOutput={loadAllOutput} showLimits={false} />
      </section>)}
  </div>;
}

function ShellTaskOutput({ task, loadOutput }: { task: ShellTask; loadOutput: LoadShellTaskOutput }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [output, setOutput] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!expanded || task.output) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await loadOutput(task.shellId);
        if (!closed) { setOutput(next); setFailed(false); }
      } catch {
        if (!closed) setFailed(true);
      }
      if (!closed && task.status === "running") timer = setTimeout(() => { void poll(); }, 1000);
    };
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, [expanded, loadOutput, task.output, task.shellId, task.status]);
  return <details onToggle={(event) => {
    setExpanded(event.currentTarget.open);
    if (!event.currentTarget.open) { setOutput(undefined); setFailed(false); }
  }}>
    <summary className="cursor-pointer text-micro">{t("shellTasks.output")}</summary>
    {expanded && (failed ? <p role="alert">{t("shellTasks.listFailed")}</p>
      : <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-micro">{task.output || output}</pre>)}
  </details>;
}

export function ShellTaskCommands({ tasks, working, handleAction, loadOutput, showLimits = true }: { tasks: ShellTask[]; showLimits?: boolean } & Pick<ReturnType<typeof useShellTasks>, "working" | "handleAction" | "loadOutput">) {
  const { t } = useTranslation();
  const backgroundHint = useShortcutHint("composer.backgroundCommand") ?? "";
  return <>
      {showLimits && <p className="text-micro text-muted-foreground">{t("shellTasks.limits", { shortcut: backgroundHint })}</p>}
      {tasks.length === 0 && <EmptyState role="status" className="p-0" title={t("shellTasks.empty")} />}
      <ul className="max-h-80 space-y-3 overflow-y-auto" aria-label={t("shellTasks.title")}>
        {tasks.map((task) => <li key={task.shellId} className="space-y-1 rounded border border-border p-2">
          <code className="block whitespace-pre-wrap break-all text-micro">{task.command}</code>
          {task.route && <p className="text-micro text-muted-foreground">{commandRouteLabel(task.route, t)}</p>}
          {task.cwd && <p className="truncate font-mono text-micro text-muted-foreground" title={task.cwd}>{task.cwd}</p>}
          <p className="text-micro text-muted-foreground" role="status">{t(`shellTasks.${task.status}`)} · {t(task.backgrounded ? "shellTasks.background" : "shellTasks.foreground")}</p>
          {task.endedBy && <p className="text-micro text-muted-foreground">{t(`shellTasks.endedBy.${task.endedBy}`)}</p>}
          {task.canBackground && <Button size="sm" variant="outline" disabled={working} onClick={() => void handleAction("background", task.shellId)}>{t("shellTasks.moveBackground")}</Button>}
          {task.canStop && <Button size="sm" variant="outline" disabled={working} onClick={() => void handleAction("stop", task.shellId)}>{t("shellTasks.stop")}</Button>}
          {(task.hasOutput || task.output) && <ShellTaskOutput task={task} loadOutput={loadOutput} />}
          {task.outputTruncated && <p className="text-micro text-muted-foreground">{t("shellTasks.outputPreview")}</p>}
        </li>)}
      </ul>
  </>;
}
