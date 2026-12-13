// Menu builders read live state and rebuild when window or plugin state changes.
import { runAppZoomCommand } from "./app-zoom.js";
import { app, Menu, type MenuItemConstructorOptions } from "electron";
import { CHANNELS } from "../contract/app-contract.js";
import { getLocale, t } from "../i18n/index.js";
import { getPluginViewLabel } from "../shared/plugin-view-label.js";
import { normalizeSettingsTab } from "../shared/settings-tabs.js";
import { getMainWindow, getServices } from "./app-state.js";
import type { MainWindow } from "./main-window-host.js";
import {
  requestNativeChromeRefresh,
  requestOpenNewMainWindow,
  requestShowOrCreateMainWindow,
} from "./native-window-coordinator.js";
import { NO_SHORTCUT_OVERRIDES, resolveShortcut, shortcutPlatformOf, type ShortcutId } from "../shared/shortcuts.js";

/** A menu item's accelerator is the user's binding for its registry row. Before services exist (the first menu at boot)
 * no settings are loaded yet, so the row's default applies; the menu is rebuilt once settings change. */
function menuAccelerator(id: Extract<ShortcutId, `menu.${string}`>): string | undefined {
  const shortcuts = getServices()?.settingsService.get("shortcuts") ?? NO_SHORTCUT_OVERRIDES;
  return resolveShortcut(id, shortcuts, shortcutPlatformOf(process.platform)) ?? undefined;
}

function activateView(viewKey: string) {
  getMainWindow()?.webContents.send(CHANNELS.view.activate, { viewKey });
}

// Restore or create the main window, then activate inline settings; defer IPC until did-finish-load if needed.
export function activateInlineSettings(tabInput: unknown = "llm"): void {
  requestShowOrCreateMainWindow("settings-open");
  activateInlineSettingsInWindow(getMainWindow(), tabInput);
}

export function activateInlineSettingsInWindow(win: MainWindow | null, tabInput: unknown): void {
  if (!win || win.isDestroyed()) return;
  const settingsTab = normalizeSettingsTab(tabInput);
  const send = () => {
    if (!win.isDestroyed()) {
      win.webContents.send(CHANNELS.view.activate, { viewKey: "settings", settingsTab });
    }
  };
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", send);
  } else {
    send();
  }
}

function createViewMenu() {
  const services = getServices();
  if (!services) return { label: t("be_main.menuPlugins"), submenu: [] as MenuItemConstructorOptions[] };
  const pluginViews = services.pluginRuntime
    .listUiExtensions()
    .filter((item) => item.extension.slot === "sidebar")
    .map((item) => ({
      key: `plugin:${item.pluginId}:${item.extension.id}`,
      label: getPluginViewLabel(item, getLocale()),
    }));
  return {
    label: t("be_main.menuPlugins"),
    submenu: [
      { label: t("be_main.menuHome"), click: () => activateView("home") },
      ...pluginViews.map((item) => ({
        label: item.label,
        click: () => activateView(item.key),
      })),
    ],
  };
}

export function createSettingsMenuItem(): MenuItemConstructorOptions {
  return {
    label: t("be_main.menuSettings"),
    accelerator: menuAccelerator("menu.settings"),
    click: () => {
      activateInlineSettings("llm");
    },
  };
}

function isMainWindowAlwaysOnTop(): boolean {
  const mainWindow = getMainWindow();
  return mainWindow !== null && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop();
}

export function createAlwaysOnTopMenuItem(): MenuItemConstructorOptions {
  return {
    label: t("be_main.menuAlwaysOnTop"),
    type: "checkbox",
    checked: isMainWindowAlwaysOnTop(),
    click: () => {
      const mainWindow = getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return;
      mainWindow.setAlwaysOnTop(!isMainWindowAlwaysOnTop());
      requestNativeChromeRefresh();
    },
  };
}

export function createZoomMenuItems(): MenuItemConstructorOptions[] {
  const run = (command: "in" | "out" | "reset") => () => { void runAppZoomCommand(command).catch(() => console.warn("Could not save app zoom")); };
  return [
    { label: t("be_main.menuZoomIn"), accelerator: menuAccelerator("menu.zoomIn"), click: run("in") },
    { label: t("be_main.menuZoomIn"), accelerator: menuAccelerator("menu.zoomInShifted"), visible: false, acceleratorWorksWhenHidden: true, click: run("in") },
    { label: t("be_main.menuZoomIn"), accelerator: menuAccelerator("menu.zoomInKeypad"), visible: false, acceleratorWorksWhenHidden: true, click: run("in") },
    { label: t("be_main.menuZoomOut"), accelerator: menuAccelerator("menu.zoomOut"), click: run("out") },
    { label: t("be_main.menuZoomOut"), accelerator: menuAccelerator("menu.zoomOutShifted"), visible: false, acceleratorWorksWhenHidden: true, click: run("out") },
    { label: t("be_main.menuZoomOut"), accelerator: menuAccelerator("menu.zoomOutKeypad"), visible: false, acceleratorWorksWhenHidden: true, click: run("out") },
    { label: t("be_main.menuResetZoom"), accelerator: menuAccelerator("menu.resetZoom"), click: run("reset") },
  ];
}

function createDisplayMenu(): MenuItemConstructorOptions {
  return {
    label: t("be_main.menuView"),
    submenu: [
      { role: "reload" },
      ...createZoomMenuItems(),
      { type: "separator" },
      createAlwaysOnTopMenuItem(),
    ],
  };
}

function createHelpMenu(): MenuItemConstructorOptions {
  return {
    label: t("be_main.menuHelp"),
    role: "help",
    submenu: [
      { label: t("be_main.menuGettingStarted"), click: () => activateInlineSettings("getting-started") },
    ],
  };
}

function createNewWindowMenuItem(): MenuItemConstructorOptions {
  return {
    label: t("be_main.menuNewWindow"),
    accelerator: menuAccelerator("menu.newWindow"),
    click: () => {
      requestOpenNewMainWindow("menu-new-window");
    },
  };
}

function createEditMenu(): MenuItemConstructorOptions {
  return {
    label: t("be_main.menuEdit"),
    submenu: [
      { role: "undo", label: t("be_main.menuUndo") },
      { role: "redo", label: t("be_main.menuRedo") },
      { type: "separator" },
      { role: "cut", label: t("be_main.menuCut") },
      { role: "copy", label: t("be_main.menuCopy") },
      { role: "paste", label: t("be_main.menuPaste") },
      { role: "pasteAndMatchStyle", label: t("be_main.menuPasteAndMatchStyle") },
      { role: "delete", label: t("be_main.menuDelete") },
      { type: "separator" },
      { role: "selectAll", label: t("be_main.menuSelectAll") },
    ],
  };
}

export function refreshApplicationMenu() {
  const settingsMenuItem = createSettingsMenuItem();
  const editMenu = createEditMenu();
  const displayMenu = createDisplayMenu();
  const helpMenu = createHelpMenu();
  const template: MenuItemConstructorOptions[] =
    process.platform === "darwin"
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              createNewWindowMenuItem(),
              createAlwaysOnTopMenuItem(),
              settingsMenuItem,
              { type: "separator" },
              { role: "quit" },
            ],
          },
          editMenu,
          createViewMenu(),
          displayMenu,
          helpMenu,
        ]
      : [
          { label: t("be_main.menuApp"), submenu: [createNewWindowMenuItem(), createAlwaysOnTopMenuItem(), settingsMenuItem, { type: "separator" }, { role: "quit" }] },
          editMenu,
          createViewMenu(),
          displayMenu,
          helpMenu,
        ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
