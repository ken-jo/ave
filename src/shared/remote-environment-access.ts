/** What the screen of an opened computer may ask of it. Closed: a name that is not here is refused, and an event that is not here is not sent. */
import { CHANNELS, PERMISSIONS, SETTINGS, WORK_BOARD } from "../contract/app-contract.js";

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
  // Projects.
  CHANNELS.workspace.listRoots,
  // What the frame around them shows.
  PERMISSIONS.getMode,
  PERMISSIONS.getConversationShellRoute,
  PERMISSIONS.sandboxCapability,
  CHANNELS.app.info,
  CHANNELS.bootstrap.statusGet,
  CHANNELS.surface.setActive,
  CHANNELS.llm.getModelCatalog,
  CHANNELS.settings.get,
  CHANNELS.settings.hasApiKey,
]);

/** Asked for by the screen as it starts, and empty from afar: these stay at the computer itself. */
export const REMOTE_EMPTY_ANSWERS: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  [CHANNELS.plugins.uiList, []],
  [CHANNELS.mcp.servers, []],
  [CHANNELS.skills.list, { skills: [] }],
  [CHANNELS.prompts.list, { prompts: [], templates: [] }],
  [CHANNELS.prompts.listSummaries, { prompts: [] }],
  [WORK_BOARD.setProjectScope, false],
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
  SETTINGS.updated,
];
