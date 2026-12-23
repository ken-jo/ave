import { describe, expect, it } from "vitest";
import { decodeRemote, encodeRemote } from "../remote-environment-wire.js";

describe("the wire of an opened computer", () => {
  it("keeps what Electron's IPC keeps", () => {
    const value = {
      nothing: undefined, none: null, list: [1, undefined, "a"], at: new Date(5), bytes: new Uint8Array([0, 255, 7]),
      map: new Map<unknown, unknown>([["a", new Set([1])]]), $: "bytes", nested: { $: "undefined", v: 1 },
    };
    expect(decodeRemote(encodeRemote(value))).toEqual(value);
    expect(decodeRemote(encodeRemote(undefined))).toBeUndefined();
  });

  it("refuses a mark it does not know", () => {
    expect(() => decodeRemote('{"$":"function"}')).toThrow("remote-environment-wire-invalid");
  });
});
