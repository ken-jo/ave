export const SETTINGS_TABS = [
  "llm",
  "agent-setup",
  "appearance",
  "chat",
  "notifications",
  "web",
  "startup",
  "shortcuts",
  "permissions",
  "proxy",
  "remote-surfaces",
  "roles",
  "usage",
  "diagnostics",
  "mcp",
  "plugin-config",
  "marketplace",
  "getting-started",
  "about",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

/** Tab → i18n label key. The settings panel's own nav and anything OUTSIDE the panel that has to name the current tab (the top-bar path) read the same map, so a renamed tab cannot
 * end up with two different labels depending on which surface is doing the naming. Keys only; resolving them needs the renderer's `t`, and this module is shared with the main process. */
export const SETTINGS_TAB_LABEL_KEYS: Record<SettingsTab, string> = {
  llm: "settingsContent.tabLlm",
  "agent-setup": "settingsContent.tabAgentSetup",
  appearance: "settingsContent.tabAppearance",
  chat: "settingsContent.tabChat",
  notifications: "settingsContent.tabNotifications",
  web: "settingsContent.tabWeb",
  startup: "settingsContent.tabStartup",
  shortcuts: "settingsContent.tabShortcuts",
  permissions: "settingsContent.tabPermissions",
  proxy: "settingsContent.tabProxy",
  "remote-surfaces": "settingsContent.tabRemoteSurfaces",
  roles: "settingsContent.tabRoles",
  usage: "settingsContent.tabUsage",
  diagnostics: "settingsContent.tabDiagnostics",
  mcp: "settingsContent.tabMcp",
  "plugin-config": "settingsContent.tabPluginConfig",
  marketplace: "settingsContent.tabMarketplace",
  "getting-started": "settingsContent.tabGettingStarted",
  about: "settingsContent.tabAbout",
};

/** Settings links resolve globally unique DOM section anchors; tests check registry and anchors in both directions. */
export const SETTINGS_SECTIONS: Record<SettingsTab, readonly string[]> = {
  llm: ["llm-providers", "llm-model-chooser", "llm-thinking", "llm-fallback", "llm-pricing-overrides", "llm-model-catalog"],
  "agent-setup": [
    "agent-presets", "agent-orchestrator", "agent-safety-filter", "llm-compaction", "llm-memory-manager", "memory-embeddings", "agent-background", "local-models",
  ],
  appearance: ["appearance-language", "appearance-theme", "appearance-font", "appearance-terminal", "appearance-zoom"],
  chat: [
    "chat-optimization",
    "chat-busy-enter",
    "chat-stream-smoothing",
    "chat-processing-display",
    "chat-experimental",
    "chat-privacy",
    "session-indexing",
  ],
  notifications: ["chat-signals", "notifications-delivery", "notifications-notices"],
  web: ["web-search-engine", "web-api-key", "web-view-flow", "web-address-search"],
  startup: [
    "startup-shortcut",
    "startup-launch",
    "startup-rendering",
    "startup-corp-ca",
    "startup-system-behavior",
  ],
  shortcuts: ["shortcuts-list"],
  permissions: [
    "permissions-policy-summary",
    "permissions-judge",
    "permissions-policy",
    "permissions-approval-dialog",
    "permissions-work-board-approvals",
    "permissions-work-board-worktrees",
    "permissions-os-sandbox",
    "permissions-network",
    "permissions-rules",
    "permissions-directories",
  ],
  proxy: ["proxy-connection"],
  "remote-surfaces": [
    "remote-own-computers",
    "remote-environment",
    "remote-work",
    "remote-tailnet",
    "remote-tailnet-observer",
    "remote-messaging-connections",
    "remote-telegram",
    "remote-local-api",
  ],
  roles: ["roles-agents", "roles-memory", "roles-preferences", "roles-presets", "roles-preview"],
  usage: ["usage-workspace", "usage-summary"],
  diagnostics: [
    "diagnostics-bundle",
    "diagnostics-log-file",
    "diagnostics-crash",
    "diagnostics-telemetry",
  ],
  mcp: ["mcp-servers"],
  "plugin-config": ["plugin-config-installed", "plugin-config-performance"],
  marketplace: ["marketplace-inventory", "marketplace-maintenance"],
  "getting-started": ["getting-started-milestones", "getting-started-guides", "getting-started-approvals", "getting-started-visibility", "getting-started-release-notes", "getting-started-extras"],
  about: ["about-system-info", "about-updates", "about-report", "chat-documents"],
};

/** Strict membership: is this the id of a tab this build actually ships? Separate from `normalizeSettingsTab`, which answers "llm" for anything it cannot place. That answer is right
 * for a persisted tab id or a stale deep link; the panel has to open on something; and wrong for a caller deciding whether a destination exists at all, which needs to be able to say no. */
export function isSettingsTab(tab: unknown): tab is SettingsTab {
  return typeof tab === "string" && (SETTINGS_TABS as readonly string[]).includes(tab);
}

/** Is `section` one of the anchors `tab` actually renders? */
export function isSettingsSection(tab: SettingsTab, section: unknown): boolean {
  if (typeof section !== "string" || !SETTINGS_SECTIONS[tab].includes(section)) return false;
  if (section !== "session-indexing") return true;
  return typeof process !== "undefined" && typeof process.platform === "string"
    ? process.platform === "win32"
    : /\bWindows NT\b/u.test(globalThis.navigator?.userAgent ?? "");
}

/** A settings destination: the page, and optionally the section within it. */
export interface SettingsPath {
  tab: SettingsTab;
  section?: string;
}

/** Keep the anchored path grammar aligned with the manifest schema's JSON pattern; tests pin both and validate every registered destination. */
export const SETTINGS_PATH_PATTERN = "^[a-z][a-z0-9-]*(/[a-z][a-z0-9-]*)?$";

/** Parse `"<tab>"` or `"<tab>/<section>"` into a destination this build can reach, or `null`. Fail-closed on purpose, and strict where `normalizeSettingsTab` is lenient. The callers are trust boundaries; a marketplace announcement's
 * button and a plugin manifest's onboarding highlight; so a path this build cannot honour has to yield NO destination. Resolving it to the landing tab would point a button labelled "turn on the sandbox" at the model page instead. */
export function parseSettingsPath(path: unknown): SettingsPath | null {
  if (typeof path !== "string") return null;
  const segments = path.split("/");
  if (segments.length > 2) return null;
  const [tab, section] = segments;
  if (tab === "chat" && section === "chat-documents") return { tab: "about", section };
  if (tab === "chat" && section === "chat-signals") return { tab: "notifications", section };
  if ((tab === "llm" && (section === "llm-compaction" || section === "llm-memory-manager")) || (tab === "chat" && section === "memory-embeddings")) {
    return { tab: "agent-setup", section };
  }
  if (!isSettingsTab(tab)) return null;
  if (section === undefined) return { tab };
  return isSettingsSection(tab, section) ? { tab, section } : null;
}

export function normalizeSettingsTab(tab: unknown): SettingsTab {
  if (tab === "privacy") return "chat";
  // The plugin-perf tab was merged into plugin-config ("성능만 병합"); keep old deep links / persisted tab ids resolving to the config tab that now hosts the performance section.
  if (tab === "plugin-perf") return "plugin-config";
  // The former "general" tab was split up (account → Model, stats → Usage, system info → the new "about" tab). Old
  // persisted/deep-link "general" ids land on the new default landing surface, the Model tab that now hosts the account section.
  if (tab === "general") return "llm";
  // Tailnet is one remote surface among several rather than a tab of its own, so its page became the
  // Remote surfaces tab. Old persisted/deep-link ids still resolve to the page that hosts the Tailnet section.
  if (tab === "tailnet-access") return "remote-surfaces";
  return isSettingsTab(tab) ? tab : "llm";
}
