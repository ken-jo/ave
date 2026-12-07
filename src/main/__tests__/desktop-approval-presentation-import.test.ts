import { expect, it, vi } from "vitest";

it("imports desktop approval presentation without loading storage or Windows path facts", async () => {
  const loaded: string[] = [];
  vi.resetModules();
  vi.doMock("../../lib/log-file-sink.js", (importOriginal) => {
    loaded.push("log-file-sink");
    return importOriginal();
  });
  vi.doMock("../../shared/ave-home.js", (importOriginal) => {
    loaded.push("ave-home");
    return importOriginal();
  });
  vi.doMock("../../shared/windows-path-facts.js", (importOriginal) => {
    loaded.push("windows-path-facts");
    return importOriginal();
  });

  await import("../desktop-approval-presentation.js");

  expect(loaded).toEqual([]);
});
