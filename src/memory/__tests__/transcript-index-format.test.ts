import { hash } from "node:crypto";
import { expect, it } from "vitest";
import { compareKey, fingerprint, get, order, put, writeFingerprint } from "../transcript-index-format.js";

it("preserves unsigned 64-bit file positions and rejects unsafe counts", () => {
  const bytes = Buffer.alloc(10, 0xff);
  for (const value of [0, 1, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, Number.MAX_SAFE_INTEGER, 0]) {
    put(bytes, 1, value);
    expect(bytes.readBigUInt64LE(1)).toBe(BigInt(value));
    expect(get(bytes, 1)).toBe(value);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[9]).toBe(0xff);
  }
  for (const value of [-1, 0.1, NaN, Infinity, 2 ** 53]) {
    expect(() => put(bytes, 1, value)).toThrow("corrupt");
  }
  for (const value of [2n ** 53n, 2n ** 64n - 1n]) {
    bytes.writeBigUInt64LE(value, 1);
    expect(() => get(bytes, 1)).toThrow("corrupt");
  }
});

it("writes exactly the existing eight-byte UTF-16LE ID fingerprint without touching the ordinal", () => {
  const row = Buffer.alloc(16, 0xff);
  for (const id of ["a", "한글😀", "\ud800"]) {
    writeFingerprint(row, id);
    expect(row.subarray(0, 8)).toEqual(hash("sha256", Buffer.from(id, "utf16le"), "buffer").subarray(0, 8));
    expect(row.readBigUInt64LE()).toBe(fingerprint(id));
    expect(row.readBigUInt64LE(8)).toBe(2n ** 64n - 1n);
  }
});

it("orders full-width unsigned keys and uses the second word only on composite tables", () => {
  const keys = [0n, 0xffffffffn, 1n << 32n, 1n << 53n, (1n << 53n) + 1n, 1n << 63n, (1n << 64n) - 1n];
  const rows = Buffer.alloc(keys.length * 16);
  for (const [i, key] of keys.entries()) rows.writeBigUInt64LE(key, i * 16);
  for (const i of keys.keys()) for (const j of keys.keys()) {
    expect(compareKey(rows, rows, i * 16, j * 16)).toBe(Math.sign(i - j));
  }
  const a = Buffer.alloc(16), b = Buffer.alloc(16);
  a.writeBigUInt64LE(1n << 63n, 8);
  b.writeBigUInt64LE((1n << 63n) + 1n, 8);
  expect(order("rows", a, b)).toBe(0);
  for (const table of ["ids", "tools", "schedules", "claims", "navigation"] as const) {
    expect(order(table, a, b)).toBe(-1);
  }
});
