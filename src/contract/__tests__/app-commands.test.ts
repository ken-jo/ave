import { describe, expect, it } from "vitest";
import {
  APP_COMMANDS,
  APP_SETTING_KEYS,
  APPROVAL_COMMANDS,
  appCommandToolName,
  type AppCommandSpec,
  findAppCommand,
  sanitizeAppCommandCaller,
} from "../app-commands.js";
import { NATIVE_CONTEXT_MENU_COMMANDS } from "../../shared/native-context-menu.js";

const TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

describe("app command table", () => {
  it("has unique ids of the form domain.verb", () => {
    const ids = APP_COMMANDS.map((spec) => spec.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of APP_COMMANDS) expect(spec.id).toBe(`${spec.domain}.${spec.verb}`);
  });

  it("derives MCP tool names that satisfy the tool-name rule and never collide", () => {
    const names = APP_COMMANDS.map((spec) => appCommandToolName(spec.id));
    for (const name of names) expect(name).toMatch(TOOL_NAME);
    expect(new Set(names).size).toBe(names.length);
    expect(appCommandToolName("conversation.mark-unread")).toBe("conversation_mark_unread");
  });

  it("mirrors a native UI action only under that action's own id", () => {
    for (const spec of APP_COMMANDS) {
      if (!("uiAction" in spec) || spec.uiAction === undefined) continue;
      expect(NATIVE_CONTEXT_MENU_COMMANDS).toContain(spec.uiAction);
      expect(spec.id).toBe(spec.uiAction);
    }
  });

  it("names the place in Ave for every app-only row, and only there", () => {
    for (const spec of APP_COMMANDS) {
      const where = "where" in spec ? spec.where : undefined;
      if (spec.class === "app-only") expect(where, spec.id).toMatch(/Ave/);
      else expect(where, spec.id).toBeUndefined();
    }
  });

  it("documents every runnable row with a paragraph, and every row with a fixed `data` shape with a JSON example", () => {
    const rows: readonly AppCommandSpec[] = APP_COMMANDS;
    for (const spec of rows) {
      if (spec.class === "app-only") {
        expect(spec.doc, spec.id).toBeUndefined();
        expect(spec.example, spec.id).toBeUndefined();
        continue;
      }
      expect(spec.doc, spec.id).toMatch(/\S.*\.$/s);
      if (spec.output.startsWith("`{")) expect(spec.example, spec.id).toBeDefined();
      if (spec.example === undefined) continue;
      const example = JSON.parse(spec.example) as Record<string, unknown>;
      // The example names the fields the shape names, and no others.
      const named = [...spec.output.matchAll(/[{,]\s*([a-zA-Z]+)\??(?=[,:}\s])/g)].map((match) => match[1]);
      for (const key of Object.keys(example)) expect(named, `${spec.id} ${key}`).toContain(key);
    }
  });

  it("marks the data fields a command can leave out as optional", () => {
    // Fields the runner adds only when present: no default project, a mode notice, an untitled conversation, an undated message.
    const optional: Record<string, readonly string[]> = {
      "project.list": ["defaultRoot", "label"],
      "permission.set-mode": ["notice"],
      "conversation.show": ["title", "createdAt"],
    };
    for (const [id, fields] of Object.entries(optional)) {
      for (const field of fields) expect(findAppCommand(id)?.output, `${id} ${field}`).toMatch(new RegExp(`\\b${field}\\?`));
    }
  });

  it("keeps a rest argument last and positional", () => {
    for (const spec of APP_COMMANDS) {
      const args = spec.args as readonly { positional: boolean; rest?: true }[];
      args.forEach((arg, index) => {
        if (!arg.rest) return;
        expect(arg.positional, spec.id).toBe(true);
        expect(index, spec.id).toBe(args.length - 1);
      });
    }
  });

  it("derives the approval-card list from the table", () => {
    expect([...APPROVAL_COMMANDS].sort()).toEqual([
      "conversation.archive", "conversation.delete", "permission.set-mode", "plugin.disable", "plugin.uninstall", "project.archive",
      "project.remove",
    ]);
  });

  // The card-less surface is pinned row by row: adding a row to `write` or `send`, or a writable settings key, must
  // change this test, so a risky row cannot slip into a no-card class unreviewed.
  it("pins every card-less command and every writable settings key", () => {
    const ids = (cls: string) => APP_COMMANDS.filter((spec) => spec.class === cls).map((spec) => spec.id).sort();
    expect(ids("write")).toEqual([
      "conversation.mark-read", "conversation.mark-unread", "conversation.pin", "conversation.rename", "conversation.unarchive",
      "conversation.unpin", "project.edit", "project.pin", "project.unarchive", "project.unpin", "settings.set",
    ]);
    expect(ids("send")).toEqual(["conversation.send"]);
    expect(ids("read")).toEqual([
      "conversation.list", "conversation.show", "permission.mode", "plugin.list", "plugin.skills", "project.list",
      "settings.get", "settings.keys", "usage.range", "usage.summary",
    ]);
    expect(ids("approval")).toEqual([
      "conversation.archive", "conversation.delete", "permission.set-mode", "plugin.disable", "plugin.uninstall", "project.archive",
      "project.remove",
    ]);
    expect(APP_SETTING_KEYS.filter((entry) => entry.valid).map((entry) => entry.key).sort()).toEqual([
      "appearance.darkScheme", "appearance.language", "appearance.lightScheme", "appearance.mode", "appearance.zoomLevel",
      "chat.autoCompact", "chat.busyEnterMode", "chat.processingDisplayLevel", "llm.model",
    ]);
    expect(APP_SETTING_KEYS.filter((entry) => entry.condition).map((entry) => entry.key)).toEqual(["llm.model"]);
  });

  it("knows nothing outside the table", () => {
    expect(findAppCommand("conversation.list")?.class).toBe("read");
    expect(findAppCommand("permission.add-rule")).toBeUndefined();
    expect(findAppCommand("ave:chat:session-delete")).toBeUndefined();
  });
});

describe("caller attribution", () => {
  it("keeps a clean claim", () => {
    expect(sanitizeAppCommandCaller({ claimedAgent: "claude-code", claimedTitle: "Tidy sidebar", via: "cli" }))
      .toEqual({ claimedAgent: "claude-code", claimedTitle: "Tidy sidebar", via: "cli" });
  });

  it("strips control and bidi characters and caps the length", () => {
    const caller = sanitizeAppCommandCaller({ claimedAgent: "evil\u202eedoc\n", claimedTitle: "x".repeat(300) });
    expect(caller?.claimedAgent).toBe("evil edoc");
    expect(caller?.claimedTitle).toHaveLength(120);
  });

  it.each([
    ["U+00AD soft hyphen", "\u00ad"], ["U+061C Arabic letter mark", "\u061c"], ["U+180E Mongolian vowel separator", "\u180e"],
    ["U+2060 word joiner", "\u2060"], ["U+2061 function application", "\u2061"], ["U+2062 invisible times", "\u2062"],
    ["U+2063 invisible separator", "\u2063"], ["U+2064 invisible plus", "\u2064"], ["U+FEFF byte order mark", "\ufeff"],
  ])("strips the invisible format character %s", (_name, char) => {
    expect(sanitizeAppCommandCaller({ claimedAgent: `cla${char}ude`, claimedTitle: `${char}tidy${char}` }))
      .toEqual({ claimedAgent: "cla ude", claimedTitle: "tidy" });
  });

  it("drops unknown transports and non-object claims", () => {
    expect(sanitizeAppCommandCaller({ via: "renderer" })).toBeUndefined();
    expect(sanitizeAppCommandCaller("claude-code")).toBeUndefined();
    expect(sanitizeAppCommandCaller(null)).toBeUndefined();
  });
});
