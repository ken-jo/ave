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
});
