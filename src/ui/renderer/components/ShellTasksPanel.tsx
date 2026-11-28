import { EmptyState } from "../../../components/ui/empty-state.js";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { ShellTask, ShellTaskAction } from "../../../shared/shell-tasks.js";
import type { AveApi } from "../types.js";
import type { ComposerHandle } from "./Composer.js";
import { matchesShortcut, useShortcutHint } from "../hooks/use-shortcuts.js";

interface ShellTasksPanelProps {
  api: Pick<AveApi, "chatListShellTasks" | "chatControlShellTask">;
  sessionId: string;
  composerRef: RefObject<ComposerHandle | null>;
}

type ShellTaskList = { sessionId: string } & (
  | { status: "ready" | "stale"; tasks: ShellTask[] }
  | { status: "failed" }
);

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
    if (!open) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      await refresh();
      if (!cancelled) timer = setTimeout(() => { void poll(); }, 1000);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, refresh]);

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

  return { open, handleOpenChange, list: list?.sessionId === sessionId ? list : null, actionError, working, handleAction };
}

export function ShellTaskCommands({ tasks, working, handleAction }: { tasks: ShellTask[] } & Pick<ReturnType<typeof useShellTasks>, "working" | "handleAction">) {
  const { t } = useTranslation();
  const backgroundHint = useShortcutHint("composer.backgroundCommand") ?? "";
  return <>
      <p className="text-xs text-muted-foreground">{t("shellTasks.limits", { shortcut: backgroundHint })}</p>
      {tasks.length === 0 && <EmptyState role="status" className="p-0" title={t("shellTasks.empty")} />}
      <ul className="max-h-80 space-y-3 overflow-y-auto" aria-label={t("shellTasks.title")}>
        {tasks.map((task) => <li key={task.shellId} className="space-y-1 rounded border border-border p-2">
          <code className="block whitespace-pre-wrap break-all text-xs">{task.command}</code>
          <p className="text-xs text-muted-foreground" role="status">{t(`shellTasks.${task.status}`)} · {t(task.backgrounded ? "shellTasks.background" : "shellTasks.foreground")}</p>
          {task.canBackground && <Button size="sm" variant="outline" disabled={working} onClick={() => void handleAction("background", task.shellId)}>{t("shellTasks.moveBackground")}</Button>}
          {task.canStop && <Button size="sm" variant="outline" disabled={working} onClick={() => void handleAction("stop", task.shellId)}>{t("shellTasks.stop")}</Button>}
          {task.output && <details><summary className="cursor-pointer text-xs">{t("shellTasks.output")}</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-xs">{task.output}</pre></details>}
          {task.outputTruncated && <p className="text-xs text-muted-foreground">{t("shellTasks.outputPreview")}</p>}
        </li>)}
      </ul>
  </>;
}
