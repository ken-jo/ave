import { describe, expect, it } from "vitest";
import { wireObject } from "../../boot/desktop-loopback.js";
import { clearedSettings, restoreClearedSettings } from "../settings-clearing.js";

/** What the core sees of a window's patch. */
const crossed = (patch: object) => restoreClearedSettings(wireObject(patch), clearedSettings(patch));

describe("clearing a setting across the protocol", () => {
  it.each([
    ["one model's image input", { llm: { vendors: { openai: { imageInput: { "gpt-6": undefined } } } } }],
    ["the project and location", { llm: { vendors: { "vertex-ai": { vertexProject: undefined, vertexLocation: undefined } } } }],
    ["the address, next to a saved value", { llm: { vendors: { "openai-compatible": { baseUrl: undefined, wire: "chat" } } } }],
  ])("keeps %s cleared", (_name, patch) => {
    // toStrictEqual tells an undefined member from a missing one.
    expect(crossed(patch)).toStrictEqual(patch);
  });

  it("does not name what the store reads as leave alone", () => {
    const patch = { llm: { provider: undefined, marketplaceProviderPresetId: undefined, vendors: { openai: { model: "gpt-6" } } } };
    expect(clearedSettings(patch)).toEqual([]);
    expect(crossed(patch)).toStrictEqual({ llm: { vendors: { openai: { model: "gpt-6" } } } });
  });

  it.each([
    ["an unknown provider", { llm: { vendors: { nobody: {} } } }, ["llm", "vendors", "nobody", "baseUrl"]],
    ["an unknown setting", { llm: { vendors: { openai: {} } } }, ["llm", "vendors", "openai", "apiKey"]],
    ["an inherited name", { llm: { vendors: { openai: {} } } }, ["llm", "vendors", "openai", "constructor"]],
    ["a whole provider", { llm: { vendors: {} } }, ["llm", "vendors", "openai"]],
    ["another section", { features: {} }, ["features", "osToolSandbox"]],
    ["a setting that also has a value", { llm: { vendors: { openai: { baseUrl: "https://example.com" } } } }, ["llm", "vendors", "openai", "baseUrl"]],
    ["a setting whose provider the patch does not name", {}, ["llm", "vendors", "openai", "baseUrl"]],
    ["no name", {}, []],
  ])("refuses %s", (_name, patch, path) => {
    expect(restoreClearedSettings(patch, [path])).toBeNull();
  });

  it.each([
    ["a section's setting", { features: { osToolSandbox: undefined } }, ["features", "osToolSandbox"]],
    ["a setting of llm itself", { llm: { pinnedModels: undefined } }, ["llm", "pinnedModels"]],
    ["a group inside appearance", { appearance: { terminalFont: { family: undefined } } }, ["appearance", "terminalFont", "family"]],
  ])("names %s, so the core refuses it instead of losing it", (_name, patch, path) => {
    expect(clearedSettings(patch)).toEqual([path]);
    expect(crossed(patch)).toBeNull();
  });

  it("does not name what is inside one stored value", () => {
    expect(clearedSettings({ system: { sidebarState: { pinned: undefined } } })).toEqual([]);
  });
});
