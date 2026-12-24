import { open, writeFile } from "node:fs/promises";
import { AGENT_SETUP_FILE_MAX_BYTES, readAgentSetup, writeAgentSetup, type AgentSetupExport, type AgentSetupImport } from "../../shared/agent-setup-file.js";
import { compactionModelSelection } from "../../shared/compaction-model.js";
import { SETTINGS } from "../../shared/ipc-channels.js";
import { memoryManagerModelSelection } from "../../shared/memory-manager-model.js";
import { createLogger } from "../../lib/logger.js";
import { askPath, askSavePath } from "../core-dialogs.js";
import { createCoreChannels } from "../core-command.js";
import type { IpcDeps } from "../types.js";

const log = createLogger("agent-setup");
const FILTERS = [{ name: "JSON", extensions: ["json"] }];

/** The file's text, or null when it is larger than any setup. */
async function readSmallFile(path: string): Promise<string | null> {
  const file = await open(path);
  try {
    const { bytesRead, buffer } = await file.read(Buffer.alloc(AGENT_SETUP_FILE_MAX_BYTES + 1));
    return bytesRead > AGENT_SETUP_FILE_MAX_BYTES ? null : buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Writes the agent setup to a file and reads one back. Neither changes a setting: the page lists what a file would change first. */
export function registerAgentSetupHandlers({ settingsService }: IpcDeps): void {
  const { handleChange } = createCoreChannels();

  handleChange(SETTINGS.agentSetupExport, async (): Promise<AgentSetupExport> => {
    const llm = settingsService.get("llm");
    const features = settingsService.get("features");
    const { text, leftOut } = writeAgentSetup({
      orchestrator: settingsService.get("orchestrator"),
      safetyFilter: settingsService.get("safetyFilter"),
      compaction: compactionModelSelection(llm, settingsService.get("marketplace")?.installedProviderPresets).model,
      memoryManager: memoryManagerModelSelection(llm),
      idlePreferenceRefresh: features?.idlePreferenceRefresh ?? false,
      idleMemoryConsolidation: features?.idleMemoryConsolidation ?? false,
    });
    const path = await askSavePath({ defaultPath: "ave-agent-setup.json", filters: FILTERS });
    if (!path) return { ok: true, saved: false, leftOut };
    try {
      await writeFile(path, text);
      return { ok: true, saved: true, leftOut };
    } catch (error) {
      log.warn({ error }, "agent setup file not written");
      return { ok: false, error: "agent-setup-write-failed" };
    }
  });

  handleChange(SETTINGS.agentSetupImport, async (): Promise<AgentSetupImport> => {
    const path = await askPath({ properties: ["openFile"], filters: FILTERS });
    if (!path) return { ok: true, setup: null };
    try {
      const text = await readSmallFile(path);
      return text === null ? { ok: false, error: "agent-setup-invalid" } : readAgentSetup(text);
    } catch (error) {
      log.warn({ error }, "agent setup file not read");
      return { ok: false, error: "agent-setup-read-failed" };
    }
  });
}
