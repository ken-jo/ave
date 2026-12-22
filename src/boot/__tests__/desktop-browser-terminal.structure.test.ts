import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const stores = source("../steps/workflow-stores.ts");

describe("desktop tool effects", () => {
  it("types and waits for terminal disclosure through the desktop protocol", () => {
    expect(stores).toContain("desktopTerminalCommands(");
    expect(stores).toContain("...desktopTerminalCommands(");
  });

  it("routes the native browser fetch through the desktop protocol", () => {
    expect(stores).toContain("desktopBrowserFetch(");
  });
});
