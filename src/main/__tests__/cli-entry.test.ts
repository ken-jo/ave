import { describe, expect, it } from "vitest";
import { APP_COMMAND_DOMAINS } from "../../contract/app-command-domains.js";
import { cliEntryRequested } from "../cli-entry.js";

const packaged = (...args: string[]) => cliEntryRequested(["C:/Program Files/Ave/Ave.exe", ...args], { defaultApp: false });
const dev = (...args: string[]) => cliEntryRequested(["electron", "dist/src/main/app-entry.js", ...args], { defaultApp: true });

describe("cliEntryRequested", () => {
  it.each([...APP_COMMAND_DOMAINS, "guide", "skills", "mcp", "help"])("routes `%s` to the command line", (word) => {
    expect(packaged(word, "list")).toEqual([word, "list"]);
    expect(dev(word)).toEqual([word]);
  });

  it("skips the Electron and Chromium switches that precede the command", () => {
    expect(packaged("--user-data-dir=D:/tmp/ave", "--remote-debugging-port=0", "--enable-logging", "conversation", "list", "--json"))
      .toEqual(["conversation", "list", "--json"]);
  });

  it("takes the word after a leading `--` as the command", () => {
    expect(packaged("--", "conversation", "list")).toEqual(["conversation", "list"]);
    expect(packaged("--", "--help")).toBeNull();
  });

  it("does not read the dev script path as a command", () => {
    expect(cliEntryRequested(["electron", "conversation"], { defaultApp: true })).toBeNull();
  });

  it.each([
    [[]],
    [["ave://open/conversation"]],
    [["D:/work/project"]],
    [["unknown", "list"]],
    [["--exec", "conversation"]],
    [["conversation", "list", "--exec=hi"]],
    [["--set-secret", "conversation"]],
  ])("leaves %j to the desktop app", (args) => {
    expect(packaged(...args)).toBeNull();
  });
});
