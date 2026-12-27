import { describe, expect, it } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import {
  SETTINGS_PATH_PATTERN,
  SETTINGS_SECTIONS,
  SETTINGS_TABS,
  isSettingsSection,
  normalizeSettingsTab,
  parseSettingsPath,
} from "../settings-tabs.js";
import manifestSchema from "../../../schemas/plugin-manifest.schema.json" with { type: "json" };

const pathGrammar = new RegExp(SETTINGS_PATH_PATTERN);

describe("normalizeSettingsTab", () => {
  it("keeps every current tab id addressable", () => {
    for (const tab of SETTINGS_TABS) {
      expect(normalizeSettingsTab(tab)).toBe(tab);
    }
  });

  it("resolves retired tab ids to the page that absorbed them", () => {
    // Persisted tab ids and deep links must survive upgrades rather than land on unrelated defaults.
    expect(normalizeSettingsTab("privacy")).toBe("chat");
    expect(normalizeSettingsTab("plugin-perf")).toBe("plugin-config");
    expect(normalizeSettingsTab("general")).toBe("llm");
    expect(normalizeSettingsTab("tailnet-access")).toBe("remote-surfaces");
  });

  it("falls back to the landing tab for anything it cannot resolve", () => {
    for (const value of ["", "not-a-tab", undefined, null, 7, {}, ["chat"]]) {
      expect(normalizeSettingsTab(value)).toBe("llm");
    }
  });
});

describe("SETTINGS_SECTIONS", () => {
  it("covers every shipped tab", () => {
    expect(Object.keys(SETTINGS_SECTIONS).sort()).toEqual([...SETTINGS_TABS].sort());
  });

  it("names each section once across the whole panel", () => {
    // Anchor ids must be unique across mounted tabs so arrival does not depend on the active tab.
    const ids = Object.values(SETTINGS_SECTIONS).flatMap((sections) => [...sections]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("spells every id in the kebab-case the path grammar accepts", () => {
    const host = process.platform;
    setProcessPlatform("win32");
    try {
      for (const [tab, sections] of Object.entries(SETTINGS_SECTIONS)) {
        for (const section of sections) {
          expect(`${tab}/${section}`).toMatch(pathGrammar);
          expect(parseSettingsPath(`${tab}/${section}`)).toEqual({ tab, section });
        }
      }
    } finally {
      setProcessPlatform(host);
    }
  });

  it("gives every tab at least one place to land", () => {
    for (const tab of SETTINGS_TABS) {
      expect(SETTINGS_SECTIONS[tab].length).toBeGreaterThan(0);
    }
  });
});

describe("SETTINGS_PATH_PATTERN", () => {
  /** The manifest schema's own copy of the grammar, found by its arm's kind. */
  const schemaPattern = (() => {
    const arms = (
      manifestSchema.definitions.pluginOnboardingAction as {
        oneOf: { properties: { kind: { const: string }; path?: { pattern?: string } } }[];
      }
    ).oneOf;
    return arms.find((arm) => arm.properties.kind.const === "settings")?.properties.path?.pattern;
  })();

  it("is the grammar the manifest schema shapes an onboarding path with", () => {
    // Keep manifest grammar and registry lookup aligned so accepted links can actually resolve.
    expect(schemaPattern).toBe(SETTINGS_PATH_PATTERN);
  });

  it("admits every tab and section this build registers", () => {
    for (const tab of SETTINGS_TABS) expect(tab).toMatch(pathGrammar);
    for (const sections of Object.values(SETTINGS_SECTIONS)) {
      for (const section of sections) expect(section).toMatch(pathGrammar);
    }
  });

  it.each([
    ["a bare tab id", "permissions"],
    ["a tab and a section", "permissions/permissions-os-sandbox"],
    ["a doubled separator inside a segment", "a--b"],
  ])("accepts %s", (_case, value) => {
    expect(pathGrammar.test(value)).toBe(true);
  });

  it.each([
    ["a segment opening with a digit", "2fa"],
    ["a section opening with a digit", "llm/2fa"],
    ["a bare hyphen", "-"],
    ["a segment opening with a hyphen", "-llm"],
    ["an empty path", ""],
    ["a third segment", "llm/llm-thinking/on"],
    ["an uppercase segment", "LLM"],
  ])("rejects %s", (_case, value) => {
    expect(pathGrammar.test(value)).toBe(false);
  });
});

describe("isSettingsSection", () => {
  it("answers only for the tab that anchors the section", () => {
    expect(isSettingsSection("permissions", "permissions-os-sandbox")).toBe(true);
    expect(isSettingsSection("llm", "permissions-os-sandbox")).toBe(false);
    expect(isSettingsSection("permissions", "not-a-section")).toBe(false);
  });

  it("rejects a non-string", () => {
    for (const value of [undefined, null, 7, {}, ["permissions-os-sandbox"]]) {
      expect(isSettingsSection("permissions", value)).toBe(false);
    }
  });
});

describe("parseSettingsPath", () => {
  it.each(["darwin", "linux"] as const)("keeps Windows-only destinations unavailable on %s", platform => {
    const host = process.platform;
    setProcessPlatform(platform);
    try {
      expect(parseSettingsPath("chat/session-indexing")).toBeNull();
    } finally {
      setProcessPlatform(host);
    }
  });

  it("accepts a bare tab and reports no section", () => {
    expect(parseSettingsPath("permissions")).toEqual({ tab: "permissions" });
    expect(parseSettingsPath("remote-surfaces")).toEqual({ tab: "remote-surfaces" });
    // Sections that moved to Agent setup open there from their old address.
    for (const [old, section] of [["llm/llm-compaction", "llm-compaction"], ["llm/llm-memory-manager", "llm-memory-manager"], ["chat/memory-embeddings", "memory-embeddings"]] as const) {
      expect(parseSettingsPath(old), old).toEqual({ tab: "agent-setup", section });
    }
  });

  it("accepts a tab and one of its own sections", () => {
    expect(parseSettingsPath("permissions/permissions-os-sandbox")).toEqual({
      tab: "permissions",
      section: "permissions-os-sandbox",
    });
  });

  it.each([
    ["an unknown tab", "sandbox"],
    ["a retired tab id", "tailnet-access"],
    ["a section this tab does not anchor", "llm/permissions-os-sandbox"],
    ["an unknown section", "permissions/turn-it-on"],
    ["a third segment", "permissions/permissions-os-sandbox/on"],
    ["an empty path", ""],
    ["a trailing separator", "permissions/"],
    ["a leading separator", "/permissions"],
    ["a bare separator", "/"],
    ["surrounding whitespace", " permissions "],
    ["a non-string", 7],
    ["undefined", undefined],
    ["null", null],
    ["an object", {}],
  ])("rejects %s", (_case, value) => {
    expect(parseSettingsPath(value)).toBeNull();
  });

  it("does not fold a retired tab id the way normalizeSettingsTab does", () => {
    // Strict action parsing must reject invalid destinations instead of opening a default page.
    expect(normalizeSettingsTab("tailnet-access")).toBe("remote-surfaces");
    expect(parseSettingsPath("tailnet-access")).toBeNull();
  });
});
