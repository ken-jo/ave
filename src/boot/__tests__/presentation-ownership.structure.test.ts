import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("presentation ownership", () => {
  it("constructs the boot question gate with a surface reference lookup", () => {
    const stores = source("../steps/workflow-stores.ts");
    expect(stores).toContain("ctx.host.desktop?.resolveQuestionSurface");
    expect(stores).not.toContain("promptSurfaceResolver");
  });

  it("uses the shared partition clear port at boot and for uninstall", () => {
    expect(source("../../boot.ts")).not.toContain("clearRetiredPartition");
    expect(source("../assemble-services.ts")).not.toContain("clearAuthPartitionService");
    expect(source("../../plugins/uninstall-lifecycle.ts")).toContain("deps.pluginWindows.clear(");
  });

  it("types, waits and acts in pages through the desktop protocol", () => {
    const stores = source("../steps/workflow-stores.ts");
    expect(stores).toContain("...desktopTerminalCommands(");
    expect(stores).toContain("loadActions: desktop.loadBrowserActions");
    expect(source("../desktop-host-runtime.ts")).toContain("return desktopBrowserActions(browserTabRegistry,");
    expect(stores).toContain("requestTabOp: desktopBrowserTabOp(browserTabRegistry)");
    expect(source("../../tools/browser-tools-execute.ts")).not.toMatch(/\.settle\(|pickFiles|awaitBrowserPopupNavigation|deps\.tabs\.requestTabOp/);
  });

  it("keeps native renderer identity inside the desktop host", () => {
    expect(source("../host-runtime.ts")).not.toContain("WebContents");
    expect(source("../steps/plugin-tool-executor.ts")).not.toContain("surfaceForContents");
  });
});
