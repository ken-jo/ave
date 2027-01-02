import { beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({
  settings: { userDataDir: "C:\\data", denyRead: [] as string[], denyWrite: [] as string[] },
  documents: "C:\\Users\\alice\\Documents",
  homes: ["C:\\Users\\alice"],
  privateRoots: ["C:\\rt"],
  sessions: "C:\\Users\\alice\\.ave\\sessions",
}));
vi.mock("../../permissions/os-sandbox.js", () => ({
  appOwnedSandboxPrivateRoots: () => live.privateRoots,
  getSandboxPolicySettings: () => live.settings,
  runWithSandboxWritePreflight: async <T>(_signal: AbortSignal | undefined, run: () => T) => run(),
  scopedWindowsDocumentsPath: () => () => live.documents,
}));
vi.mock("../../permissions/sensitive-paths.js", () => ({ getConfiguredSessionReadPolicy: () => ({ allowRead: [live.sessions], denyRead: [] }) }));
vi.mock("../../shared/policy-home.js", () => ({ policyHomeAnchors: () => live.homes }));

import { _resetParserContainerRulesForTest, mayParseFromWorkingDirectory, parserContainerRules } from "../parser-container-rules.js";

const initial = { ...live };
const home = (name: string, parent = "C:\\rt\\homes") => `${parent}\\${name}`;
const rules = (path: string) => ({ allowWrite: [path], denyRead: [`${path}\\.ssh`, "C:\\Users\\alice\\.ssh", path.toLowerCase().replaceAll("\\", "/")] });

describe("the text that may load from its folder while it is parsed", () => {
  it.each([
    "using module .\\x", "# note\nUSING assembly .\\x.dll", "u\u017Fing module .\\x", "<# a #>using namespace System",
    "Configuration C { Import-DscResource -ModuleName .\\x }", "\"$(configuration C { })\"", "$a = { param($x) Configuration C { } }",
  ])("is %j", (text) => expect(mayParseFromWorkingDirectory(text)).toBe(true));

  it.each(["Get-ChildItem .\\src", ". .\\b.ps1", "#requires -Modules .\\x", "Import-Module .\\x", "us`ing module .\\x"])(
    "is not %j", (text) => expect(mayParseFromWorkingDirectory(text)).toBe(false));
});

describe("the prepared rules of a parser in its own HOME", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("SystemRoot", "C:\\Windows");
    Object.assign(live, initial);
    _resetParserContainerRulesForTest();
  });

  const prepare = async (path: string) => {
    const compose = vi.fn(async () => rules(path));
    expect(await parserContainerRules(path, compose)).toEqual(rules(path));
    return compose.mock.calls.length;
  };

  it("serve the next parser with its own HOME in every row", async () => {
    expect(await prepare(home("Ab1"))).toBe(1);
    expect(await prepare(home("Cd2"))).toBe(0);
    expect(await prepare(home("Ef3"))).toBe(0);
  });

  it.each<[string, () => void]>([
    ["the home folder", () => { live.homes = ["C:\\Users\\bob"]; }],
    ["the user data folder", () => { live.settings = { ...live.settings, userDataDir: "D:\\data" }; }],
    ["the PowerShell path", () => { vi.stubEnv("SystemRoot", "D:\\Windows"); }],
    ["a policy setting", () => { live.settings = { ...live.settings }; }],
    ["a read rule added in place", () => { live.settings.denyRead = ["C:\\private"]; }],
    ["a write rule added in place", () => { live.settings.denyWrite = ["C:\\private"]; }],
    ["the Documents folder", () => { live.documents = "D:\\Documents"; }],
    ["the saved sessions folder", () => { live.sessions = "D:\\sessions"; }],
    ["a private root", () => { live.privateRoots = ["D:\\rt"]; }],
    ["an environment variable", () => { vi.stubEnv("AVE_PARSER_RULES_ROW", "1"); }],
  ])("are prepared anew after a change of %s", async (_name, change) => {
    live.settings = { ...live.settings, denyRead: [], denyWrite: [] };
    await prepare(home("Ab1"));
    change();
    expect(await prepare(home("Cd2"))).toBe(1);
    expect(await prepare(home("Ef3"))).toBe(0);
  });

  it("are prepared anew for a HOME in another place", async () => {
    await prepare(home("Ab1"));
    expect(await prepare(home("Cd2", "D:\\rt\\homes"))).toBe(1);
  });

  it("are not kept when a source moved while they were composed", async () => {
    await parserContainerRules(home("Ab1"), async () => { live.documents = "D:\\Documents"; return rules(home("Ab1")); });
    expect(await prepare(home("Cd2"))).toBe(1);
  });

  it("are not kept after a failure, nor when they are not plain data", async () => {
    await expect(parserContainerRules(home("Ab1"), async () => { throw new Error("no policy"); })).rejects.toThrow("no policy");
    await parserContainerRules(home("Ab1"), async () => ({ paths: new Set(["C:\\a"]) }));
    expect(await prepare(home("Cd2"))).toBe(1);
  });

  it("cannot be changed through what a parser was given", async () => {
    const given = await parserContainerRules(home("Ab1"), async () => rules(home("Ab1")));
    given.denyRead.length = 0;
    expect(await prepare(home("Cd2"))).toBe(0);
  });
});
