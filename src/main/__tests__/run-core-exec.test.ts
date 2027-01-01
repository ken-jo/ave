import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openFileOutput } from "../run-core-exec.js";

it("writes events to a file in order, after what is already there, and finishes before it returns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ave-exec-output-"));
  const fd = openSync(join(dir, "events"), "w");
  try {
    writeSync(fd, "first\n");
    const output = openFileOutput(fd);
    expect(output).toBeDefined();
    const lines = Array.from({ length: 500 }, (_, index) => `{"event":${index},"text":"${"x".repeat(index)}"}\n`);
    for (const line of lines) output?.stream.write(line);
    await output?.finish();
    expect(readFileSync(join(dir, "events"), "utf8")).toBe(`first\n${lines.join("")}`);
    // The descriptor belongs to the process and stays open.
    writeSync(fd, "last\n");
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("leaves a folder, a pipe or a closed descriptor to the process's own stream", () => {
  // No process has this descriptor open.
  expect(openFileOutput(2 ** 30)).toBeUndefined();
  if (process.platform === "win32") return;
  const folder = openSync(tmpdir(), "r");
  try { expect(openFileOutput(folder)).toBeUndefined(); } finally { closeSync(folder); }
});
