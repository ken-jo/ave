import { strict as assert } from "node:assert";
import fs from "node:fs";
import { join } from "node:path";

export const SESSION_ID = "aaaaaaaa-1111-4222-8333-000000000000";
export const STRIDE = 16 * 1024;
export const MIB = 1024 * 1024;

// The turn number seeds all ids, timestamps and payloads. Each turn is exactly 16 KiB.
export function turn(i: number): string {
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

export function sessionPath(home: string) {
  return join(home, "sessions", `${SESSION_ID}.jsonl`);
}

export function generate(home: string, sizeMiB: number) {
  fs.mkdirSync(join(home, "sessions"), { recursive: true });
  const path = sessionPath(home);
  const fd = fs.openSync(path, "wx", 0o600);
  try {
    for (let i = 0; i < sizeMiB * MIB / STRIDE; i++) fs.writeFileSync(fd, turn(i));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.writeFileSync(join(home, "sessions", `${SESSION_ID}.meta.json`), JSON.stringify({ sessionKind: "main", title: "Synthetic log" }));
  assert.equal(fs.statSync(path).size, sizeMiB * MIB);
}
