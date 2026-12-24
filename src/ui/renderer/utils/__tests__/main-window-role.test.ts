// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_REFUSAL_EVENT } from "../../../../shared/main-window-role.js";
import { BUILTIN_VIEWS, type BuiltinViewKey } from "../../../../shared/view-key.js";
import { buildQuickActions } from "../../components/command-actions.js";
import { commandRefusedFromAfar, filterSlashCommands } from "../../components/slash-picker-data.js";
import { isSecondaryMainWindow, ownsMainLayout, viewRefusedFromAfar } from "../main-window-role.js";

afterEach(() => window.history.replaceState(null, "", "/"));

const views = Object.keys(BUILTIN_VIEWS) as BuiltinViewKey[];
const commands = () => {
  const run = vi.fn();
  return buildQuickActions({ setActiveView: run, openSettings: run, handleNewChat: run, openNewSurface: run, pluginViews: [], locale: "ko" }).map(({ id }) => id);
};

it("leads from an opened screen only to what is on it, and says so of the rest", () => {
  const said = vi.fn();
  window.addEventListener(REMOTE_REFUSAL_EVENT, said);
  expect(views.filter((view) => viewRefusedFromAfar(view))).toEqual([]);
  expect(commands()).toContain("settings");
  expect(said).not.toHaveBeenCalled();

  window.history.replaceState(null, "", "/?aveWindow=remote");
  expect(views.filter((view) => !viewRefusedFromAfar(view))).toEqual(["home", "project-home", "terminal"]);
  expect(said).toHaveBeenCalledTimes(views.length - 3);
  expect(viewRefusedFromAfar("plugin:a:b")).toBe(true);
  expect(commands()).toEqual(["home", "new-chat", "new-terminal-panel"]);
  expect(filterSlashCommands("").map(({ cmd }) => cmd)).toEqual(["/load"]);
  expect(["/memory", "/permission mode allow", "/load 1234", "/etc/hosts", "hello"].map(commandRefusedFromAfar)).toEqual([true, true, false, false, false]);
  window.removeEventListener(REMOTE_REFUSAL_EVENT, said);
});

describe("isSecondaryMainWindow", () => {
  it("reads the role main puts on a secondary window's document", () => {
    expect(isSecondaryMainWindow("?aveWindow=secondary")).toBe(true);
    expect(isSecondaryMainWindow("")).toBe(false);
    expect(isSecondaryMainWindow("?aveWindow=primary")).toBe(false);
    expect(isSecondaryMainWindow("?other=secondary")).toBe(false);
    expect(isSecondaryMainWindow("?aveWindow=remote")).toBe(true);
  });
});

describe("ownsMainLayout", () => {
  it("is the first window and the screen of an opened computer, not a further window here", () => {
    expect(["", "?aveWindow=remote", "?aveWindow=secondary"].map(ownsMainLayout)).toEqual([true, true, false]);
  });
});
