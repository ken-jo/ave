import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const stores = source("../steps/workflow-stores.ts");

describe("desktop tool effects", () => {
  it("types and waits for terminal disclosure through the desktop protocol", () => {
    expect(stores).toContain("...desktopTerminalCommands(");
  });

  it("routes page actions, tab operations and the upload picker through the desktop protocol", () => {
    expect(stores).toContain("return desktopBrowserActions(browserTabRegistry,");
    expect(stores).toContain("requestTabOp: desktopBrowserTabOp(browserTabRegistry)");
    const tools = source("../../tools/browser-tools-execute.ts");
    expect(tools).not.toMatch(/\.settle\(|pickFiles|awaitBrowserPopupNavigation|deps\.tabs\.requestTabOp/);
  });
});
