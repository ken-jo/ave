import { onTestFinished } from "vitest";
import { ObservationDaemon } from "../../observation/daemon.js";
import { TerminalObservationAdapter } from "../../observation/terminal-adapter.js";
import type { TerminalObservedCommand } from "../../shared/agent-observation.js";
import { setAgentTerminalObservationSink } from "../../tools/agent-terminal-observation.js";

export function captureTerminalCommands(sessionId: string): () => TerminalObservedCommand[] {
  const daemon = new ObservationDaemon();
  const adapter = new TerminalObservationAdapter(daemon);
  setAgentTerminalObservationSink({
    start: (identity, input) => adapter.start(identity, input),
    egress: (token, decision) => adapter.recordEgress(token, decision),
    releaseSessions: (ended) => adapter.releaseSessions(ended),
  });
  onTestFinished(() => {
    setAgentTerminalObservationSink(undefined);
    daemon.dispose();
  });
  let commands: TerminalObservedCommand[] = [];
  adapter.registerView("terminal-view", sessionId, () => true, (events) => {
    const snapshot = events.findLast((event) => event.kind === "snapshot");
    if (snapshot !== undefined) commands = snapshot.after.commands;
    const last = events.at(-1);
    if (last !== undefined) adapter.acknowledge("terminal-view", last.seq);
  });
  return () => commands;
}
