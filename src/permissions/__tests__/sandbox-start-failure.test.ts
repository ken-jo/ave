// Dependency wording changes must fail the classifier test before user-facing failure causes silently become generic.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { classifySandboxDependencyErrors } from "../sandbox-start-failure.js";
function asrtSource(file: string): string {
  return readFileSync(
    createRequire(import.meta.url).resolve(`@anthropic-ai/sandbox-runtime/dist/sandbox/${file}`),
    "utf8",
  );
}

// The message a string or template literal in the runtime's source produces, found by a fragment of its text, with every `${...}` filled by a sample path — the string the classifier would actually receive.
function emitted(source: string, fragment: string): string {
  for (const match of source.matchAll(/'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    const body = match[1] ?? match[2] ?? "";
    if (body.includes(fragment)) return body.replace(/\$\{[^}]*\}/g, "/sample/path");
  }
  throw new Error(`no literal containing ${JSON.stringify(fragment)} in the installed sandbox runtime`);
}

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

  it("classifies the messages the installed sandbox runtime actually emits", () => {
    const linux = asrtSource("linux-sandbox-utils.js");
    const manager = asrtSource("sandbox-manager.js");
    expect(classifySandboxDependencyErrors("linux", [emitted(linux, "bubblewrap (bwrap) not installed")]))
      .toEqual(["missing-bwrap"]);
    expect(classifySandboxDependencyErrors("linux", [emitted(linux, "bubblewrap (bwrap) not executable at ")]))
      .toEqual(["missing-bwrap"]);
    expect(classifySandboxDependencyErrors("linux", [emitted(linux, "socat not installed")]))
      .toEqual(["missing-socat"]);
    expect(classifySandboxDependencyErrors("linux", [emitted(linux, "socat not executable at ")]))
      .toEqual(["missing-socat"]);
    expect(classifySandboxDependencyErrors("linux", [emitted(manager, "ripgrep (")]))
      .toEqual(["missing-ripgrep"]);
  });
});
