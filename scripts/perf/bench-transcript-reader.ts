/** bun scripts/perf/bench-transcript-reader.ts --json [--full] [--fixture=<synthetic home>] */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.versions.bun) {
  const child = spawnSync("node", ["--expose-gc", "--import", "tsx", ...process.argv.slice(1)], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const SESSION_ID = "aaaaaaaa-1111-4222-8333-000000000000";
const STRIDE = 16 * 1024;
const MIB = 1024 * 1024;
const ROLES = ["user", "assistant", "tool_result", "assistant"];
const fixture = process.argv.find((arg) => arg.startsWith("--fixture="))?.slice("--fixture=".length);
const home = fixture ? resolve(fixture) : fs.mkdtempSync(join(tmpdir(), "transcript-reader-"));
process.env.AVE_HOME = home;
const path = join(home, "sessions", `${SESSION_ID}.jsonl`);

// The turn number seeds all ids, timestamps and payloads. Each turn is exactly 16 KiB.
function turn(i: number): string {
  const id = `op${i}`;
  const meta = (j: number) => ({ messageId: `m${4 * i + j}`, createdAt: 1700000000000 + 4 * i + j });
  const result = { role: "tool_result", toolUseId: id, toolName: "read_file", content: "", meta: meta(2) };
  const rows = [
    { role: "user", content: `Check the module and summarize the result. Task ${i}`, meta: meta(0) },
    { role: "assistant", content: "Reading the module.", toolCalls: [{ id, name: "read_file", input: { path: `module${i}.ts` } }], meta: meta(1) },
    result,
    { role: "assistant", content: `**Summary ${i}**\n\n- Checked the module.\n- Confirmed the expected behavior.`, meta: meta(3) },
  ];
  const lines = () => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  const fill = STRIDE - Buffer.byteLength(lines());
  const chunk = `export const value = ${i} // sample module output for the current step. `;
  result.content = chunk.repeat(Math.ceil(fill / chunk.length)).slice(0, fill);
  return lines();
}

let wholeReads = 0;
let maxRead = 0;
let readCalls = 0;
let readBytes = 0;
const { readFileSync, readSync } = fs;
fs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
  if (args[0] === path) wholeReads++;
  return readFileSync(...args);
}) as typeof readFileSync;
fs.readSync = ((...args: Parameters<typeof readSync>) => {
  const size = readSync(...args);
  readCalls++;
  readBytes += size;
  maxRead = Math.max(maxRead, size);
  return size;
}) as typeof readSync;
syncBuiltinESMExports();

try {
  const { SessionRepository } = await import("../../src/memory/session-repository.js");
  const sessions = new SessionRepository({ aveDir: home });
  if (!fixture) {
    const fd = fs.openSync(path, "wx", 0o600);
    try {
      for (let i = 0; i < 100 * MIB / STRIDE; i++) fs.writeFileSync(fd, turn(i));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.writeFileSync(join(home, "sessions", `${SESSION_ID}.meta.json`), JSON.stringify({ sessionKind: "main", title: "Synthetic log" }));
  }
  const bytes = fs.statSync(path).size;
  assert(bytes > 0 && bytes % STRIDE === 0);
  const expected = bytes / STRIDE * 4;
  const bounded = !process.argv.includes("--full") && "scanSession" in sessions;
  const samples = [];
  for (let i = -1; i < 7; i++) {
    global.gc?.();
    wholeReads = maxRead = readCalls = readBytes = 0;
    let count = 0;
    function check(value: unknown) {
      const row = value as { role: string; meta: { messageId: string; createdAt: number } };
      if (row.meta.messageId !== `m${count}` || row.meta.createdAt !== 1700000000000 + count || row.role !== ROLES[count % 4]) {
        throw new Error(`Unexpected row at ${count}`);
      }
      count++;
    }
    let failure: string | undefined;
    const start = performance.now();
    try {
      if (bounded) {
        sessions.scanSession(SESSION_ID, { onMessage: check });
      } else {
        const messages = sessions.loadSession(SESSION_ID);
        assert(messages);
        messages.forEach(check);
      }
      assert.equal(count, expected);
    } catch (error) {
      if (bounded || (error as NodeJS.ErrnoException).code !== "ERR_STRING_TOO_LONG") throw error;
      failure = "ERR_STRING_TOO_LONG";
    }
    const ms = performance.now() - start;
    if (bounded) {
      assert.equal(wholeReads, 0);
      assert(maxRead > 0 && maxRead <= MIB);
      assert.equal(readBytes, bytes);
    }
    samples.push({ i, ms, count, wholeReads, readCalls, readBytes, maxRead, failure, peakMiB: process.resourceUsage().maxRSS / 1024 });
  }
  const times = samples.slice(1).map(({ ms }) => ms).sort((a, b) => a - b);
  console.log(JSON.stringify({ bounded, bytes, expected, median: times[3], p90: times[6], samples }));
  sessions.closeSearchIndex();
} finally {
  if (!fixture) fs.rmSync(home, { recursive: true, force: true });
}
