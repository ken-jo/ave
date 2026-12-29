import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, onTestFinished, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as files from "../../shared/ave-home-authority.js";
import { inspectLargeTranscript, regularTranscript, scanTranscriptRows } from "../large-session-resume.js";

function fixture(data: string | Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "resume-reader-"));
  onTestFinished(() => cleanupTmpDir(dir));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, data);
  return file;
}

const prompt = { role: "user", content: "continue" };
const first = `${JSON.stringify(prompt)}\n`;

it("replays original rows and byte offsets across split Unicode, BOM, CRLF and unterminated input", async () => {
  const prefix = '\uFEFF{"role":"assistant","content":"';
  const fill = "x".repeat(1024 * 1024 - Buffer.byteLength(first + prefix) - 2);
  const middle = `${prefix + fill}🌱가"}\r\n \t\n`;
  const end = { role: "user", content: [{ type: "text", text: "next" }], meta: { withinTurn: true } };
  const file = fixture(first + middle + JSON.stringify(end));
  const input = await inspectLargeTranscript(file, regularTranscript(file), new AbortController().signal);
  expect(input.digest).toBe(createHash("sha256").update(first + middle + JSON.stringify(end)).digest("hex"));
  expect(input.count).toBe(3);
  expect(input.recentTurnStarts).toEqual([0]);
  for (let pass = 0; pass < 2; pass++) {
    const rows: Array<{ row: unknown; start: number }> = [];
    await input.source(item => rows.push(item));
    expect(rows).toEqual([
      { row: prompt, start: 0 },
      { row: { role: "assistant", content: `${fill}🌱가` }, start: Buffer.byteLength(first) },
      { row: end, start: Buffer.byteLength(first + middle) },
    ]);
  }
});

it("cancels a stalled digest without waiting for the worker to acknowledge", async () => {
  const file = fixture(first);
  const fd = await files.openReadOnlyFile(file);
  const open = vi.spyOn(files, "openReadOnlyFile").mockResolvedValueOnce(fd);
  const controller = new AbortController();
  const reason = new Error("stop verification");
  const post = vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker) {
    // Hold the first batch indefinitely, then cancel while the reader is awaiting its receipt.
    setImmediate(() => controller.abort(reason));
  });
  try {
    await expect(inspectLargeTranscript(file, regularTranscript(file), controller.signal)).rejects.toBe(reason);
    expect(post.mock.instances[0]).toMatchObject({ threadId: -1 });
    expect(fd.fd).toBe(-1);
  } finally {
    post.mockRestore();
    open.mockRestore();
  }
});

it("rejects a premature EOF even if the bytes read form a complete transcript", async () => {
  const file = fixture(first);
  const fd = await files.openReadOnlyFile(file);
  const open = vi.spyOn(files, "openReadOnlyFile").mockResolvedValueOnce(fd);
  // Omit only the final newline. The last row still parses, and the file version stays unchanged.
  const buffer = Buffer.from(new SharedArrayBuffer(first.length));
  buffer.write(first);
  const reads = vi.spyOn(fd, "read")
    .mockResolvedValueOnce({ bytesRead: first.length - 1, buffer })
    .mockResolvedValueOnce({ bytesRead: 0, buffer });
  try {
    await expect(inspectLargeTranscript(file, regularTranscript(file), new AbortController().signal))
      .rejects.toThrow("Incomplete transcript digest");
  } finally {
    reads.mockRestore();
    open.mockRestore();
  }
  expect(fd.fd).toBe(-1);
});

it("retains exactly the last stored boundary and its original suffix", async () => {
  const boundary = { role: "user", content: "summary", meta: { compactBoundary: true } };
  const summary = `${JSON.stringify(boundary)}\n`;
  const before = first + summary + first;
  const file = fixture(before + summary + first);
  const input = await inspectLargeTranscript(file, regularTranscript(file), new AbortController().signal);
  expect(input.count).toBe(5);
  expect(input.tail).toEqual([
    { row: boundary, start: Buffer.byteLength(before) },
    { row: prompt, start: Buffer.byteLength(before + summary) },
  ]);
});

it("preserves bytes across reused read buffers and a row spanning three chunks", async () => {
  const content = "가".repeat(800_000);
  const middle = JSON.stringify({ role: "assistant", content });
  const file = fixture(`${first}${middle}\n${first}`);
  const scan = await inspectLargeTranscript(file, regularTranscript(file), new AbortController().signal);
  expect(scan.digest).toBe(createHash("sha256").update(`${first}${middle}\n${first}`).digest("hex"));
  const rows: Array<{ row: unknown; start: number }> = [];
  await scan.source(item => rows.push(item));
  expect(rows).toEqual([
    { row: prompt, start: 0 },
    { row: { role: "assistant", content }, start: Buffer.byteLength(first) },
    { row: prompt, start: Buffer.byteLength(first + middle) + 1 },
  ]);
});

it("grows and reuses split-row storage without stale bytes across different row lengths", async () => {
  const mib = 1024 * 1024;
  const rows = [
    { role: "user", content: "x".repeat(mib + 17) },
    { role: "assistant", content: "한".repeat(mib) },
    { role: "user", content: "🙂".repeat(mib / 4) },
  ];
  const lines = rows.map(row => JSON.stringify(row));
  const data = lines.join("\r\n");
  const file = fixture(data);
  const result: Array<[unknown, number, number]> = [];
  const proof: { digest?: string } = {};
  await scanTranscriptRows(file, regularTranscript(file), (row, offset, length) => {
    result.push([row, offset, length]);
    return true;
  }, undefined, proof);
  let offset = 0;
  for (const [i, line] of lines.entries()) {
    const length = Buffer.byteLength(line) + Number(i < lines.length - 1);
    expect(result[i]).toEqual([rows[i], offset, length]);
    offset += length + 1;
  }
  expect(result).toHaveLength(rows.length);
  expect(proof.digest).toBe(createHash("sha256").update(data).digest("hex"));
});

it("decodes a non-ASCII row ending in an ASCII batch, including an unterminated last line", async () => {
  const row = { role: "user", content: `한글🙂${"a".repeat(1024 * 1024)}` };
  const file = fixture(JSON.stringify(row));
  const rows: unknown[] = [];
  await scanTranscriptRows(file, regularTranscript(file), row => { rows.push(row); return true; });
  expect(rows).toEqual([row]);
});

it.each([false, true])("only propagates a read-ahead failure when consumed (stop early: %s)", async (stop) => {
  const file = fixture(first);
  const fd = await files.openReadOnlyFile(file);
  const open = vi.spyOn(files, "openReadOnlyFile").mockResolvedValueOnce(fd);
  const read = fd.read.bind(fd);
  const reads = vi.spyOn(fd, "read").mockImplementationOnce(read).mockRejectedValueOnce(new Error("read failed"));
  try {
    const rows: unknown[] = [];
    const scan = scanTranscriptRows(file, regularTranscript(file), row => {
      rows.push(row);
      return !stop;
    });
    if (stop) await scan;
    else await expect(scan).rejects.toThrow("read failed");
    expect(rows).toEqual([prompt]);
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    open.mockRestore();
  }
  expect(fd.fd).toBe(-1);
});

it("permits a search to stop before damage but rejects malformed later bytes on a full scan", async () => {
  const file = fixture(Buffer.concat([Buffer.from(first), Buffer.from('{"role":"assistant","content":"'), Buffer.from([0xff]), Buffer.from('"}')]));
  const version = regularTranscript(file);
  const records: unknown[] = [];
  await scanTranscriptRows(file, version, (row, start, length) => {
    records.push({ row, start, length });
    return false;
  });
  expect(records).toEqual([{ row: prompt, start: 0, length: Buffer.byteLength(first) - 1 }]);
  await expect(inspectLargeTranscript(file, version, new AbortController().signal)).rejects.toThrow();
});

it("keeps byte offsets across a split row and stops synchronously at a visitor error", async () => {
  const long = JSON.stringify({ role: "assistant", content: "한".repeat(360_000) });
  const file = fixture(`${long}\r\n\n${first}{invalid}`);
  const stop = new Error("visitor stopped");
  const seen: [number, number][] = [];
  await expect(scanTranscriptRows(file, regularTranscript(file), (_row, start, length) => {
    seen.push([start, length]);
    if (seen.length === 2) throw stop;
    return true;
  })).rejects.toBe(stop);
  expect(seen).toEqual([[0, Buffer.byteLength(long) + 1], [Buffer.byteLength(long) + 3, Buffer.byteLength(first) - 1]]);
});

it("refuses partial digest proofs and out-of-bounds search cursors", async () => {
  const file = fixture(first + first);
  const version = regularTranscript(file);
  const visit = vi.fn(() => true);
  const proof: { digest?: string } = {};
  await expect(scanTranscriptRows(file, version, visit, undefined, proof, Buffer.byteLength(first))).rejects.toThrow(RangeError);
  expect(proof.digest).toBeUndefined();
  for (const offset of [-1, 0.25, Number(version.size) + 1]) {
    await expect(scanTranscriptRows(file, version, visit, undefined, undefined, offset)).rejects.toThrow(RangeError);
  }
  expect(visit).not.toHaveBeenCalled();
});

it("stops a search at the first row without prefetching a second buffer", async () => {
  const file = fixture(first + "x".repeat(1024 * 1024));
  const fd = await files.openReadOnlyFile(file);
  const open = vi.spyOn(files, "openReadOnlyFile").mockResolvedValueOnce(fd);
  const read = vi.spyOn(fd, "read");
  try {
    await scanTranscriptRows(file, regularTranscript(file), () => false, undefined, undefined, 0);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]).toEqual([expect.any(Buffer), 0, 16 * 1024, 0]);
  } finally {
    open.mockRestore();
  }
  expect(fd.fd).toBe(-1);
});

it("continues from a nonzero search offset with UTF-8 split across the first read and an unterminated last row", async () => {
  const prefix = '{"role":"user","content":"';
  const content = `${"a".repeat(16 * 1024 - 1 - prefix.length)}🙂한글`;
  const line = `${prefix}${content}"}\r\n`;
  const offset = Buffer.byteLength(first);
  const file = fixture(first + line + first.trimEnd());
  const rows: unknown[] = [];
  await scanTranscriptRows(file, regularTranscript(file), (row, start) => {
    rows.push({ row, start });
    return true;
  }, undefined, undefined, offset);
  expect(rows).toEqual([
    { row: { role: "user", content }, start: offset },
    { row: prompt, start: offset + Buffer.byteLength(line) },
  ]);
});

it("does not accept malformed JSON before a valid summary", async () => {
  const boundary = JSON.stringify({ ...prompt, meta: { compactBoundary: true } });
  const file = fixture(`${first}{"role":"assistant","content":"bad",}\n${boundary}`);
  await expect(inspectLargeTranscript(file, regularTranscript(file), new AbortController().signal)).rejects.toThrow();
});

it.each(["abort", "throw"])("stops inside a batch on visitor %s", async mode => {
  const file = fixture(first + first);
  const controller = new AbortController();
  const scan = await inspectLargeTranscript(file, regularTranscript(file), controller.signal);
  const reason = new Error("stop replay");
  const visit = vi.fn(() => {
    if (mode === "throw") throw reason;
    controller.abort(reason);
  });
  await expect(scan.source(visit)).rejects.toBe(reason);
  expect(visit).toHaveBeenCalledTimes(1);
});

it("rejects cancellation and mutation before replay and checks identity again after the last row", async () => {
  const file = fixture(first);
  const controller = new AbortController();
  const scan = await inspectLargeTranscript(file, regularTranscript(file), controller.signal);
  controller.abort(new Error("cancelled"));
  const visit = vi.fn();
  await expect(scan.source(visit)).rejects.toThrow("cancelled");
  expect(visit).not.toHaveBeenCalled();

  const current = await inspectLargeTranscript(file, regularTranscript(file), new AbortController().signal);
  await expect(current.source(item => {
    expect(item).toEqual({ row: prompt, start: 0 });
    // A blank append changes the file without introducing a message to replay.
    appendFileSync(file, "\n");
  })).rejects.toThrow("changed");
  await expect(current.source(visit)).rejects.toThrow("changed");
  expect(visit).not.toHaveBeenCalled();
});
