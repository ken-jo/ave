import { describe, expect, it, vi } from "vitest";
import { createRemoteCallLine } from "../remote-call-line.js";
import { decodeRemote, type RemoteCall } from "../remote-environment-wire.js";

const read = (body: string) => {
  const [first, ...lines] = body.split("\n");
  return { first: Number(first), ids: lines.map((line) => (decodeRemote(line) as RemoteCall).id) };
};
const call = (id: string, ...args: unknown[]): RemoteCall => ({ id, channel: "c", args });

describe("calls to the opened computer", () => {
  it("go out in their order, one request at a time, with what was asked meanwhile in the next", async () => {
    const answers: ((status: number) => void)[] = [];
    const sent: ReturnType<typeof read>[] = [];
    const ask = createRemoteCallLine({
      post: (body) => { sent.push(read(body)); return new Promise((resolve) => { answers.push(resolve); }); },
      again: async () => undefined, refused: () => undefined,
    });
    for (const id of ["a", "b", "c"]) ask(call(id));
    expect(sent).toEqual([{ first: 1, ids: ["a"] }]);
    answers[0]?.(202);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ first: 2, ids: ["b", "c"] });
  });

  it("are sent again with the same numbers when no answer came, and are not refused", async () => {
    const sent: ReturnType<typeof read>[] = [];
    const refused = vi.fn();
    const ask = createRemoteCallLine({
      post: async (body) => { if (sent.push(read(body)) < 3) throw new TypeError("no line"); return 202; },
      again: async () => undefined, refused,
    });
    ask(call("a"));
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(new Set(sent.map(({ first }) => first))).toEqual(new Set([1]));
    expect(refused).not.toHaveBeenCalled();
  });

  it("are given back when the opened computer refuses them, and a large one goes alone", async () => {
    const sent: ReturnType<typeof read>[] = [];
    const refused: string[] = [];
    const ask = createRemoteCallLine({
      post: async (body) => { sent.push(read(body)); return sent.length === 1 ? 409 : 202; },
      again: async () => undefined, refused: (ids) => { refused.push(...ids); },
    });
    ask(call("a"));
    ask(call("large", "x".repeat(1024 * 1024)));
    ask(call("b"));
    await vi.waitFor(() => expect(sent.map(({ ids }) => ids)).toEqual([["a"], ["large"], ["b"]]));
    expect(refused).toEqual(["a"]);
  });
});
