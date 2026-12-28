/** Native command menus cannot filter typed input; typing / still opens the separate inline filter menu. */
import { isRemoteMainWindow, refusedFromAfar } from "../utils/main-window-role.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { Command as CommandIcon, Paperclip, Plus } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";
import type { PluginEntry } from "../types.js";
import type { RolePreset } from "../../../data/role-presets.js";
import { useTranslation } from "../../../i18n/react.js";

import type { McpPromptEntry } from "./slash-picker-data.js";
import type { AgentPluginTemplatePrompt } from "../../../shared/agent-plugin-prompt.js";
import type { CustomCommandEntry } from "../../../shared/custom-command.js";
import { buildComposerMenuSections } from "./slash-picker-data.js";
import { loadSlashPickerRuntime } from "../hooks/use-slash-picker-runtime.js";
import { useNativeMenu } from "../hooks/use-native-context-menu.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { useShortcutHint } from "../hooks/use-shortcuts.js";

export interface SlashPickerProps {
  /** Every selectable persona, the "no persona" default included — the first submenu. */
  personas: RolePreset[];
  activePersonaId: string;
  onSelectPersona: (id: string) => void;
  /** Installed plugins — surfaced as their own submenu. */
  plugins: PluginEntry[];
  /** Open a plugin's view by its view key. */
  onSelectPlugin: (viewKey: string) => void;
  /** Insert a slash command at the caret; receives the trailing space e.g. "/help ". */
  onInsert: (cmd: string) => void;
  onRunMcpPrompt: (prompt: McpPromptEntry) => void;
  onRunPluginPrompt: (prompt: AgentPluginTemplatePrompt) => void;
  /** Lists the tile's custom slash commands, read at click time like the rest. */
  loadCustomCommands?: () => Promise<{ commands: CustomCommandEntry[] }>;
  /** Controlled open state — raised externally (e.g. Cmd/Ctrl+K). */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** At narrow widths the Add button also anchors the native command menu. */
  compactAttachment?: {
    onAttach: () => void | Promise<void>;
    disabled: boolean;
    label: string;
  };
}

export function SlashPicker({
  personas,
  activePersonaId,
  onSelectPersona,
  plugins,
  onSelectPlugin,
  onInsert,
  onRunMcpPrompt,
  onRunPluginPrompt,
  loadCustomCommands,
  open,
  onOpenChange,
  compactAttachment,
}: SlashPickerProps) {
  const { t } = useTranslation();
  const [addOpen, setAddOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const showMenu = useNativeMenu();

  const openMenu = useCallback(async () => {
    setAddOpen(false);
    // A menu of the system opens at the computer itself; typing "/" lists the commands here.
    if (refusedFromAfar()) return onOpenChange(false);
    try {
      // Read at click time rather than held open in every mounted composer: the menu is built and popped in one call, so what it
      // draws is what is connected now, and a tile that never opens it pays nothing.
      const [runtime, customCommands] = await Promise.all([
        loadSlashPickerRuntime(),
        loadCustomCommands ? loadCustomCommands().then((result) => result.commands) : Promise.resolve([]),
      ]);
      const sections = buildComposerMenuSections({
        personas,
        activePersonaId,
        plugins,
        mcpTools: runtime.mcpTools,
        mcpPrompts: runtime.mcpPrompts,
        pluginPrompts: runtime.pluginPrompts,
        customCommands,
        skills: runtime.skills,
        onSelectPersona,
        onInsert,
        onSelectPlugin,
        onRunMcpPrompt,
        onRunPluginPrompt,
      });
      // The composer can resize or unmount while loading. Use the visible trigger in either layout.
      const anchor = triggerRef.current?.getBoundingClientRect();
      if (!anchor) return;
      const shown = await showMenu({ x: anchor.left, y: anchor.bottom }, sections);
      if (!shown) console.error("[ave] composer menu was refused; nothing opened");
    } catch (err) {
      // Reading the runtime crosses IPC and can reject. Saying so beats a button that looks broken, and the flag below must be
      // released either way.
      console.error("[ave] composer menu could not be built", err);
    } finally {
      // `popup` returns as soon as the menu is on screen, and the OS owns it from
      // there — there is no close event to wait for, so the controlled flag is
      // released now. It exists to let ⌘K raise the menu, not to track it. Left
      // set, the next ⌘K would only toggle it back off and look swallowed.
      onOpenChange(false);
    }
  }, [
    personas,
    activePersonaId,
    plugins,
    onSelectPersona,
    onInsert,
    onSelectPlugin,
    onRunMcpPrompt,
    onRunPluginPrompt,
    loadCustomCommands,
    showMenu,
    onOpenChange,
  ]);

  // ⌘K sets the flag; raising the menu is the same path as a click. This runs
  // in an effect, not the render body: a render can be started and discarded,
  // and a discarded render must not pop a menu nor leave a ref claiming it did.
  // The ref guards the window between popping and the flag being released, in
  // which any unrelated re-render would otherwise pop a second menu.
  const openingRef = useRef(false);
  useEffect(() => {
    if (!open) {
      openingRef.current = false;
      return;
    }
    if (openingRef.current) return;
    openingRef.current = true;
    void openMenu();
  }, [open, openMenu]);

  const paletteHint = useShortcutHint("app.commandPalette") ?? "";
  if (addOpen && !compactAttachment) setAddOpen(false);
  if (isRemoteMainWindow()) return null;
  if (compactAttachment) {
    const { onAttach, disabled, label } = compactAttachment;
    return (
      <DropdownMenu open={addOpen} onOpenChange={setAddOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            ref={triggerRef}
            variant={addOpen ? "default" : "outline"}
            size="icon-sm"
            className="rounded-full"
            aria-label={t("inputActionBar.addActions")}
            data-testid="iab-add-button"
          >
            <Plus className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={5}
          className="max-h-(--radix-dropdown-menu-content-available-height) max-w-[min(18rem,var(--radix-dropdown-menu-content-available-width))] overflow-y-auto"
        >
          <DropdownMenuItem
            className="gap-2 data-[disabled]:text-muted-foreground"
            disabled={disabled}
            title={label}
            onSelect={() => void onAttach()}
            data-testid="iab-attach-button"
          >
            <Paperclip className="size-4 shrink-0" />
            <span>
              {t("inputActionBar.attachFile")}
              {disabled && <span className="block text-dense">{label}</span>}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem className="gap-2" onSelect={() => void openMenu()} data-testid={TEST_IDS.slashPickerTrigger}>
            <CommandIcon className="size-4 shrink-0" />
            {t("inputActionBar.commandsAndRoles")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          ref={triggerRef}
          variant="outline"
          size="icon-sm"
          aria-label={t("slashPicker.ariaLabel", { shortcut: paletteHint })}
          aria-haspopup="menu"
          data-testid={TEST_IDS.slashPickerTrigger}
          onClick={() => { void openMenu(); }}
        >
          <CommandIcon className="h-3.5 w-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{paletteHint}</TooltipContent>
    </Tooltip>
  );
}
