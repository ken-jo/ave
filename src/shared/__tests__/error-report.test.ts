import { describe, expect, it } from "vitest";
import { validateExternalUrl } from "../external-url.js";
import {
  composeErrorReport, describeErrorMessage, isReportableTurnFailure, issueAddress, ownStackFrames,
  type ErrorReportContext, type ErrorReportKind, type ReportedProblem,
} from "../error-report.js";

const BASE = "file:///Applications/Ave.app/Contents/Resources/app.asar/dist/src/";
const WORDS = { heading: "What happened?", facts: "Details" };
const CONTEXT: ErrorReportContext = {
  version: "0.17.0", platform: "darwin", osVersion: "15.5", arch: "arm64",
  lines: [{ time: Date.UTC(2026, 0, 2, 3, 4, 5), level: "error", module: "ave", message: "child process gone", facts: ["type GPU", "exit 5"] }],
};
const PRIVATE = [
  "/Users/somebody/Secret Project/plan.md", "somebody", "C:\\Users\\somebody\\notes.txt", "sk-ant-api03-abcdefghijklmnop",
  "person@example.test", "please summarise my salary letter", "build.internal.example.test", "Secret Project",
];

function hostileError(text: string): Error {
  const error = new TypeError(text);
  error.name = text;
  error.stack = [
    `TypeError: ${text}`,
    `    at ${text} (${BASE}ui/index.js:1:2)`,
    `    at render (file:///Users/somebody/Secret%20Project/dist/src/index.js:3:4)`,
    `    at run (${BASE}../../../../../../Users/somebody/x.js:3:4)`,
    `    at ok (${BASE}ui/renderer/index.js:10:20)`,
    `    at https://build.internal.example.test/app.js:1:1`,
  ].join("\n");
  return error;
}

describe("problem report text", () => {
  it.each<ErrorReportKind>(["conversation", "display", "extension", "crash", "general"])("carries no private text of a %s problem", (kind) => {
    for (const secret of PRIVATE) {
      for (const text of [secret, `Cannot read properties of undefined (reading '${secret}')`, `${secret} is not a function`, `Failed to fetch dynamically imported module: ${secret}`]) {
        const problem: ReportedProblem = { kind, code: text, error: hostileError(text), viewStack: hostileError(text).stack };
        const report = composeErrorReport(problem, { ...CONTEXT, version: text, osVersion: text, arch: text, platform: text }, WORDS, BASE);
        const { url } = issueAddress(problem, report, "darwin");
        for (const hidden of PRIVATE) {
          expect(report).not.toContain(hidden);
          expect(decodeURIComponent(url)).not.toContain(hidden);
        }
      }
    }
  });

  it("names the error, Ave's own frames, the system and the log lines", () => {
    const error = new TypeError("Cannot read properties of undefined (reading 'title')");
    error.stack = `TypeError: x\n    at Panel (${BASE}ui/renderer/index.js:10:20)\n    at node_modules/library.js:1:1`;
    expect(composeErrorReport({ kind: "display", error }, CONTEXT, WORDS, BASE)).toBe([
      "### What happened?", "", "", "", "",
      "### Details", "",
      "- Ave: 0.17.0", "- System: macOS 15.5 (arm64)", "- Problem: Part of the window could not be shown",
      "- Error: TypeError: Cannot read a property of undefined", "",
      "Stack:", "    ui/renderer/index.js:10:20", "",
      "Log (UTC):", "    03:04:05 error ave: child process gone (type GPU, exit 5)", "",
    ].join("\n"));
  });

  it("keeps the number of a view error and drops its arguments", () => {
    expect(describeErrorMessage("Minified React error #31; visit https://example.test/?args[]=person@example.test")).toBe("View error 31");
    expect(describeErrorMessage("could not open the letter to my doctor")).toBeUndefined();
  });

  it("takes no frame without the folder of the program", () => {
    expect(ownStackFrames(`Error\n    at a (${BASE}index.js:1:1)`, "")).toEqual([]);
    expect(ownStackFrames(`Error\n    at a (${BASE}index.js:1:1)`, BASE)).toEqual(["index.js:1:1"]);
  });

  it("leaves out the libraries and adds the views around the error", () => {
    const error = new Error("x");
    error.stack = `Error: x\n    at a (${BASE}react.js:2:3)\n    at b (${BASE}vendor.js:2:3)`;
    const report = composeErrorReport({ kind: "display", error, viewStack: `\n    at Panel (${BASE}renderer.js:4:5)\n    at div` }, CONTEXT, WORDS, BASE);
    expect(report).toContain("Stack:\n    renderer.js:4:5\n\n");
  });

  it("offers a report only for failures the person cannot settle", () => {
    expect(["provider", "internal", "auth", "rate-limit", "context", "network", "model", "refusal", undefined].filter(isReportableTurnFailure)).toEqual(["provider", "internal"]);
  });
});

describe("issue address", () => {
  it("prefills the form while the address fits", () => {
    const address = issueAddress({ kind: "crash" }, "What? #1 & more", "win32");
    expect(address.complete).toBe(true);
    const url = new URL(address.url);
    expect(url.origin + url.pathname).toBe("https://github.com/ken-jo/ave/issues/new");
    expect(url.searchParams.get("template")).toBe("app-error-report.yml");
    expect(url.searchParams.get("report")).toBe("What? #1 & more");
    expect(address.url).toContain("report=What%3F+%231+%26+more");
  });

  it.each([["win32", 2_000], ["darwin", 6_000]] as const)("leaves the text out on %s when it is too long", (platform, length) => {
    const address = issueAddress({ kind: "crash" }, "a".repeat(length), platform);
    expect(address.complete).toBe(false);
    expect(new URL(address.url).searchParams.has("report")).toBe(false);
  });

  it("measures the address as it is opened, with apostrophes encoded", () => {
    const problem = { kind: "crash" } as Parameters<typeof issueAddress>[0];
    const { url } = issueAddress(problem, "It didn't and couldn't.", "darwin");
    expect(validateExternalUrl(url)).toEqual({ ok: true, url });
    expect(new URL(url).searchParams.get("report")).toBe("It didn't and couldn't.");
  });

  it("counts the encoded length of other scripts and survives half a character", () => {
    expect(issueAddress({ kind: "crash" }, "\uac00".repeat(450), "darwin").complete).toBe(false);
    expect(issueAddress({ kind: "crash" }, "\ud83d", "darwin").complete).toBe(true);
  });
});
