import { describe, expect, it } from "vitest";
import { classifySandboxDependencyErrors } from "../sandbox-start-failure.js";

describe("classifySandboxDependencyErrors", () => {
  it("names each missing Linux dependency, in order and without repeats", () => {
    expect(classifySandboxDependencyErrors("linux", [
      "bubblewrap (bwrap) not installed",
      "socat not installed",
      "ripgrep (rg) not found",
      "bubblewrap (bwrap) not executable at /usr/bin/bwrap",
    ])).toEqual(["missing-bwrap", "missing-socat", "missing-ripgrep"]);
  });

  it("reports a message it does not recognise as a failed check, never drops it", () => {
    expect(classifySandboxDependencyErrors("linux", ["Running as root is not supported"]))
      .toEqual(["dependency-check-failed"]);
  });

  it("uses the generic cause for a Windows dependency check", () => {
    expect(classifySandboxDependencyErrors("win32", ["Container dependency check failed"])).toEqual(["dependency-check-failed"]);
  });

  it("refuses to classify a check that did not fail", () => {
    expect(() => classifySandboxDependencyErrors("linux", [])).toThrow(/without a dependency error/);
  });

  it.each([
    ["bubblewrap (bwrap) not installed", "missing-bwrap"],
    ["bubblewrap (bwrap) not executable at /sample/path", "missing-bwrap"],
    ["socat not installed", "missing-socat"],
    ["socat not executable at /sample/path", "missing-socat"],
    ["ripgrep (rg) not found", "missing-ripgrep"],
  ])("classifies %s", (message, cause) => {
    expect(classifySandboxDependencyErrors("linux", [message])).toEqual([cause]);
  });
});
