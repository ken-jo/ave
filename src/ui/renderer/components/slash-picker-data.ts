import { isRemoteMainWindow, refusedFromAfar } from "../utils/main-window-role.js";
import { Terminal, Zap, Puzzle, Server, Sparkles, MessageSquareText, FileText, type LucideIcon } from "lucide-react";
import { t } from "../../../i18n/runtime.js";
import type { QuickAction } from "./command-actions.js";
import type { PluginEntry } from "../types.js";
import type { RolePreset } from "../../../data/role-presets.js";
import type { AgentPluginTemplatePrompt } from "../../../shared/agent-plugin-prompt.js";
import type { CustomCommandEntry } from "../../../shared/custom-command.js";
import type { NativeMenuRow } from "../hooks/use-native-context-menu.js";

/** A single live MCP-server tool, namespaced by its server. */
export interface McpToolEntry {
  /** Namespaced tool name as registered (e.g. "serverId__toolName"). */
  name: string;
  /** Originating MCP server id. */
  serverId: string;
}

/** A prompt a connected MCP server declared. Prompts are a USER-controlled primitive: the user picks one here, the host
 * fetches it, and the server's text enters the turn with untrusted provenance. Never model-callable. */
export interface McpPromptEntry {
  name: string;
  serverId: string;
  title?: string;
  description?: string;
  arguments: Array<{ name: string; description?: string; required: boolean }>;
}

/** A single registered assistant skill. */
export interface SkillEntry {
  name: string;
  description: string;
}

/** A built-in slash command. `labelKey` resolves to a human label via i18n. */
export interface SlashCommand {
  cmd: string;
  labelKey: string;
}

/** The built-in slash commands — the one list the picker renders. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { cmd: "/new", labelKey: "slashPickerPanel.cmdNew" },
  { cmd: "/sessions", labelKey: "slashPickerPanel.cmdSessions" },
  { cmd: "/load", labelKey: "slashPickerPanel.cmdLoad" },
  { cmd: "/compact", labelKey: "slashPickerPanel.cmdCompact" },
  { cmd: "/goal", labelKey: "slashPickerPanel.cmdGoal" },
  { cmd: "/remember", labelKey: "slashPickerPanel.cmdRemember" },
  { cmd: "/memory", labelKey: "slashPickerPanel.cmdMemory" },
  { cmd: "/model", labelKey: "slashPickerPanel.cmdModel" },
  { cmd: "/vendor", labelKey: "slashPickerPanel.cmdVendor" },
  { cmd: "/tools", labelKey: "slashPickerPanel.cmdTools" },
  { cmd: "/permission", labelKey: "slashPickerPanel.cmdPermission" },
  { cmd: "/permission dir list", labelKey: "slashPickerPanel.cmdPermissionDirList" },
  { cmd: "/permission mode strict", labelKey: "slashPickerPanel.cmdPermissionModeStrict" },
  { cmd: "/permission mode auto", labelKey: "slashPickerPanel.cmdPermissionModeAuto" },
  { cmd: "/permission mode allow", labelKey: "slashPickerPanel.cmdPermissionModeAllow" },
  { cmd: "/permission hooks list", labelKey: "slashPickerPanel.cmdPermissionHooksList" },
  { cmd: "/help", labelKey: "slashPickerPanel.cmdHelp" },
];

/** The drill-down category model — one step per group, with a global search. */
export type Category = "command" | "custom-commands" | "shortcut" | "plugin" | "mcp" | "mcp-prompts" | "plugin-prompts" | "skills";

/** Stable category order for both the popover drill-down and the inline menu. */
export const CATEGORY_ORDER: Category[] = ["command", "custom-commands", "shortcut", "plugin", "mcp", "plugin-prompts", "mcp-prompts", "skills"];

export const CATEGORY_ICON: Record<Category, LucideIcon> = {
  command: Terminal,
  "custom-commands": FileText,
  shortcut: Zap,
  plugin: Puzzle,
  mcp: Server,
  "mcp-prompts": MessageSquareText,
  "plugin-prompts": MessageSquareText,
  skills: Sparkles,
};

/** Human label for a category header (i18n). */
export function catLabel(category: Category): string {
  switch (category) {
    case "command":
      return t("slashPicker.catCommand");
    case "custom-commands":
      return t("slashPicker.catCustomCommands");
    case "shortcut":
      return t("slashPicker.catShortcut");
    case "plugin":
      return t("slashPicker.catPlugin");
    case "mcp":
      return t("slashPicker.catMcp");
    case "mcp-prompts":
      return t("slashPicker.catMcpPrompts");
    case "plugin-prompts":
      return t("slashPicker.catPluginPrompts");
    case "skills":
      return t("slashPicker.catSkills");
  }
}

/** Normalize a typed query for case-insensitive substring matching. */
function normalizeSlashQuery(query: string): string {
  return query.trim().toLowerCase();
}

/** Carried out by the window itself; the others need the keyboard of the computer that holds the conversation. */
const LOAD_COMMAND = "/load";

/** True for a typed command that an opened screen cannot give; the person is told. Sent on, it would reach the model as plain text. */
export function commandRefusedFromAfar(text: string): boolean {
  const [name = ""] = text.trim().split(/\s/u);
  return name !== LOAD_COMMAND && SLASH_COMMANDS.some(({ cmd }) => cmd === name) && refusedFromAfar();
}

/** Filter the built-in commands by a normalized query, matching either the raw command string or its translated label. */
export function filterSlashCommands(query: string): SlashCommand[] {
  const q = normalizeSlashQuery(query);
  const commands = isRemoteMainWindow() ? SLASH_COMMANDS.filter(({ cmd }) => cmd === LOAD_COMMAND) : SLASH_COMMANDS;
  if (!q) return commands;
  return commands.filter(
    ({ cmd, labelKey }) => cmd.includes(q) || t(labelKey).toLowerCase().includes(q),
  );
}

/** Filter view shortcuts (QuickAction[]) by label substring. */
export function filterActions(actions: QuickAction[], query: string): QuickAction[] {
  const q = normalizeSlashQuery(query);
  if (!q) return actions;
  return actions.filter((a) => a.label.toLowerCase().includes(q));
}

/** Filter installed plugins by label substring. */
export function filterPlugins(plugins: PluginEntry[], query: string): PluginEntry[] {
  const q = normalizeSlashQuery(query);
  if (!q) return plugins;
  return plugins.filter((p) => p.label.toLowerCase().includes(q));
}

/** Filter live MCP-server tools by name or server-id substring. */
export function filterMcpTools(tools: McpToolEntry[], query: string): McpToolEntry[] {
  const q = normalizeSlashQuery(query);
  if (!q) return tools;
  return tools.filter(
    (m) => m.name.toLowerCase().includes(q) || m.serverId.toLowerCase().includes(q),
  );
}

/** Filter registered skills by name or description substring. */
export function filterSkills(skills: SkillEntry[], query: string): SkillEntry[] {
  const q = normalizeSlashQuery(query);
  if (!q) return skills;
  return skills.filter(
    (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
  );
}

/** Composer menus contain message input, with long catalogs in submenus; route navigation remains in the sidebar and typed
 * filtering in the inline menu. */
export function buildComposerMenuSections(input: {
  personas: RolePreset[];
  activePersonaId: string;
  plugins: PluginEntry[];
  mcpTools: McpToolEntry[];
  mcpPrompts: McpPromptEntry[];
  pluginPrompts: AgentPluginTemplatePrompt[];
  /** Project and personal command files; absent when the surface cannot list them. */
  customCommands?: CustomCommandEntry[];
  skills: SkillEntry[];
  onSelectPersona: (id: string) => void;
  onInsert: (cmd: string) => void;
  onSelectPlugin: (viewKey: string) => void;
  onRunMcpPrompt: (prompt: McpPromptEntry) => void;
  onRunPluginPrompt: (prompt: AgentPluginTemplatePrompt) => void;
}): Array<{ items: NativeMenuRow[] }> {
  const categories: NativeMenuRow[] = [];
  const push = (category: Category, rows: NativeMenuRow[]): void => {
    if (rows.length === 0) return;
    categories.push({ id: `category:${category}`, label: catLabel(category), submenu: rows });
  };

  if (input.personas.length > 0) {
    categories.push({
      id: "category:persona",
      label: t("slashPicker.catPersona"),
      submenu: input.personas.map((persona) => ({
        id: `persona:${persona.id}`,
        label: persona.name,
        checked: persona.id === input.activePersonaId,
        onSelect: () => input.onSelectPersona(persona.id),
      })),
    });
  }
  push("command", SLASH_COMMANDS.map((command) => ({
    id: `command:${command.cmd}`,
    label: `${command.cmd} — ${t(command.labelKey)}`,
    // The trailing space is what lets the user keep typing arguments.
    onSelect: () => input.onInsert(`${command.cmd} `),
  })));
  // Inserted rather than run: the command's arguments are typed after it, and the main process expands the file when the
  // message is sent.
  push("custom-commands", (input.customCommands ?? []).map((command) => ({
    id: `custom-command:${command.name}`,
    label: `/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ""}`,
    sublabel: command.description || t(command.scope === "project"
      ? "slashPicker.customCommandProject"
      : "slashPicker.customCommandUser"),
    onSelect: () => input.onInsert(`/${command.name} `),
  })));
  push("plugin", input.plugins.map((plugin) => ({
    id: `plugin:${plugin.viewKey}`,
    label: plugin.label,
    onSelect: () => input.onSelectPlugin(plugin.viewKey),
  })));
  push("mcp", input.mcpTools.map((tool) => ({
    id: `mcp:${tool.serverId}:${tool.name}`,
    label: tool.name,
    onSelect: () => input.onInsert(`/${tool.name} `),
  })));
  push("plugin-prompts", input.pluginPrompts.map((prompt) => ({
    id: `plugin-prompt:${prompt.id}`,
    label: `${prompt.name} (${prompt.packageName})`,
    sublabel: prompt.description,
    onSelect: () => input.onRunPluginPrompt(prompt),
  })));
  push("mcp-prompts", input.mcpPrompts.map((prompt) => ({
    id: `mcp-prompt:${prompt.serverId}:${prompt.name}`,
    label: prompt.title ?? prompt.name,
    // The deleted panel drew two lines per row; `sublabel` is where a native menu keeps the second one, so what a prompt or
    // skill DOES survives here.
    ...(prompt.description === undefined ? {} : { sublabel: prompt.description }),
    onSelect: () => input.onRunMcpPrompt(prompt),
  })));
  push("skills", input.skills.map((skill) => ({
    id: `skill:${skill.name}`,
    label: skill.name,
    sublabel: skill.description,
    onSelect: () => input.onInsert(`/${skill.name} `),
  })));

  return categories.length === 0 ? [] : [{ items: categories }];
}
