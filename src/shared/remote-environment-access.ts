/** What the screen of an opened computer may ask of it. Closed: a name that is not here is refused, and an event that is not here is not sent. */
import { CHANNELS, PERMISSIONS, SETTINGS, UI, WORK_BOARD } from "../contract/app-contract.js";
import { isRecord } from "./is-record.js";

export const REMOTE_CALLS: ReadonlySet<string> = new Set([
  // Conversations: find, open, read, start, write, stop.
  CHANNELS.chat.sessions,
  CHANNELS.chat.new,
  CHANNELS.chat.sessionResume,
  CHANNELS.chat.groupRelease,
  CHANNELS.chat.getHistory,
  CHANNELS.chat.sessionHistory,
  CHANNELS.chat.send,
  CHANNELS.chat.queueInput,
  CHANNELS.chat.abort,
  CHANNELS.chat.getTurnReview,
  CHANNELS.chat.getWriteDiff,
  CHANNELS.chat.listShellTasks,
  CHANNELS.chat.listAllShellTasks,
  CHANNELS.sessionTasks.list,
  CHANNELS.sessionGoal.get,
  // Cards and questions of the conversations open there, with what an answer remembers. Main takes them only from the window that shows the card.
  PERMISSIONS.approvalPending,
  PERMISSIONS.approvalRespond,
  PERMISSIONS.userApprovalRecord,
  CHANNELS.askUserQuestion.pending,
  CHANNELS.askUserQuestion.respond,
  // The terminals opened there: their owner is that window, and the text typed into them is its person's.
  CHANNELS.terminal.spawn,
  CHANNELS.terminal.input,
  CHANNELS.terminal.resize,
  CHANNELS.terminal.kill,
  CHANNELS.terminal.preview,
  CHANNELS.terminal.blocks,
  CHANNELS.terminal.block,
  CHANNELS.terminal.control,
  CHANNELS.terminal.fileReviews,
  // Sharing an artifact by link: the opened computer opens it, and either side sees and stops it.
  CHANNELS.artifactShare.snapshot,
  CHANNELS.artifactShare.ngrokInstalled,
  CHANNELS.artifactShare.start,
  CHANNELS.artifactShare.stop,
  // Projects.
  CHANNELS.workspace.listRoots,
  // What the frame around them shows.
  PERMISSIONS.getMode,
  PERMISSIONS.getConversationShellRoute,
  // Isolation, for that conversation and for the app (owner decision 2027-01-02). `remoteCallAllowed` keeps every other security setting here.
  PERMISSIONS.setConversationShellRoute,
  PERMISSIONS.updateSecuritySettings,
  PERMISSIONS.sandboxCapability,
  CHANNELS.app.info,
  CHANNELS.bootstrap.statusGet,
  CHANNELS.surface.setActive,
  CHANNELS.llm.getModelCatalog,
  CHANNELS.settings.get,
  CHANNELS.settings.hasApiKey,
]);

/** Carried out only on a real press of the person at the other computer, which that computer's own main process vouches for. */
export const REMOTE_PRESSED_CALLS: ReadonlySet<string> = new Set([
  CHANNELS.artifactShare.start, PERMISSIONS.setConversationShellRoute, PERMISSIONS.updateSecuritySettings,
]);

/** The isolation of shell commands, and that of extensions, hooks and MCP servers. */
export const REMOTE_SECURITY_FEATURES = ["osToolSandbox", "pluginWorkerConfinement"] as const;

/** Whether a listed call may be carried out with these arguments. */
export function remoteCallAllowed(channel: string, args: readonly unknown[]): boolean {
  if (!REMOTE_CALLS.has(channel)) return false;
  if (channel !== PERMISSIONS.updateSecuritySettings) return true;
  const [asked] = args;
  const patch = isRecord(asked) ? asked.patch : undefined;
  return isRecord(patch) && Object.keys(patch).join() === "features" && isRecord(patch.features)
    && Object.keys(patch.features).every((key) => (REMOTE_SECURITY_FEATURES as readonly string[]).includes(key));
}

/** What a person presses that stays at the opened computer. Its controls do not all say so when it fails, so the page does. */
export const REMOTE_REFUSALS_SAID: ReadonlySet<string> = new Set([
  CHANNELS.attach.openFile, CHANNELS.attach.openExternal, CHANNELS.attach.registerDrop, CHANNELS.attach.redeemDrop, CHANNELS.attach.saveClipboardImage,
  CHANNELS.chat.guide, CHANNELS.chat.controlShellTask, CHANNELS.chat.stopShellTasks, CHANNELS.chat.compact, CHANNELS.chat.editResend,
  CHANNELS.chat.rewindTo, CHANNELS.chat.decideTurnReview, CHANNELS.chat.fork, CHANNELS.chat.continueLastUser, CHANNELS.chat.retryEffort,
  CHANNELS.chat.export, CHANNELS.chat.import, CHANNELS.chat.sessionUpdate, CHANNELS.chat.sessionDelete, CHANNELS.chat.branchFromCheckpoint,
  CHANNELS.sessionGoal.pause, CHANNELS.sessionGoal.resume, CHANNELS.sessionGoal.clear, CHANNELS.sessionTasks.clear,
  CHANNELS.starred.add, CHANNELS.starred.remove, CHANNELS.shell.openExternal, PERMISSIONS.setMode,
  CHANNELS.workspace.pickRoot, CHANNELS.workspace.removeRoot, CHANNELS.workspace.reveal, CHANNELS.workspace.openPath, CHANNELS.workspace.openInEditor,
  CHANNELS.workspace.saveEdit, CHANNELS.artifactShare.stopOther,
  // Menus of the system.
  UI.nativeContextMenu, UI.dynamicMenu,
]);

/** Asked for by the screen as it starts, and empty from afar: these stay at the computer itself. */
export const REMOTE_EMPTY_ANSWERS: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  [CHANNELS.plugins.uiList, []],
  [CHANNELS.mcp.servers, []],
  [CHANNELS.skills.list, { skills: [] }],
  [CHANNELS.prompts.list, { prompts: [], templates: [] }],
  [CHANNELS.prompts.listSummaries, { prompts: [] }],
  [WORK_BOARD.setProjectScope, false],
  // A changed setting may wait for a restart, and the dialog that offers it says where that is possible.
  [CHANNELS.app.relaunch, { ok: false, error: "only-at-this-computer" }],
  // "Not shown by this computer": the screen then hides that part.
  [CHANNELS.preview.observationAck, { ok: false, error: "unauthorized" }],
  [CHANNELS.browserWorkspace.getState, {
    ok: true,
    value: {
      revision: 0, bookmarks: [], history: [], sitePermissions: [], downloads: [], tabs: [], pages: [], storageStatus: "ready",
      capabilities: { fullscreen: false },
    },
  }],
]);

export const REMOTE_EVENTS: readonly string[] = [
  CHANNELS.chat.stream,
  CHANNELS.chat.fallback,
  CHANNELS.chat.queueUpdated,
  CHANNELS.chat.groupMoved,
  CHANNELS.chat.waitsAtComputer,
  CHANNELS.approval.request,
  CHANNELS.approval.settled,
  CHANNELS.askUserQuestion.request,
  CHANNELS.askUserQuestion.timeout,
  CHANNELS.terminal.data,
  CHANNELS.terminal.exit,
  CHANNELS.terminal.controlChanged,
  CHANNELS.chat.sessionsChanged,
  CHANNELS.chat.sessionsDeleted,
  CHANNELS.sessionTasks.changed,
  CHANNELS.sessionGoal.changed,
  CHANNELS.agentSpawn.event,
  CHANNELS.bootstrap.status,
  CHANNELS.workspace.rootRemoved,
  CHANNELS.artifactShare.changed,
  SETTINGS.updated,
];
