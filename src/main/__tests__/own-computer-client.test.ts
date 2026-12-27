import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requestOwnComputer } from "../own-computer-client.js";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", async (load) => ({ ...await load<typeof import("node:https")>(), request }));

const ORIGIN = "https://office.example.ts.net";
const ASK = { method: "POST", path: "/a2a/reports", body: { id: 1 } } as const;
type Answer = EventEmitter & { statusCode?: number };

/** A computer that takes the connection; `answer` says what it sends back, if anything. */
function computer(answer?: (response: Answer) => void) {
  request.mockImplementation((_url: string, { signal }: { signal: AbortSignal }, onResponse: (response: Answer) => void) => {
    const sent = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => { sent.emit("error", error); },
      end: () => {
        if (!answer) return;
        const response: Answer = Object.assign(new EventEmitter(), { statusCode: 200 });
        onResponse(response);
        answer(response);
      },
    });
    signal.addEventListener("abort", () => { sent.emit("error", signal.reason); });
    return sent;
  });
}

let timeouts: AbortController[];
beforeEach(() => {
  timeouts = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const controller = new AbortController(); timeouts.push(controller); return controller.signal; });
});
afterEach(() => { vi.restoreAllMocks(); request.mockReset(); });

it("gives up on a computer that took the connection and then froze", async () => {
  computer();
  const answer = requestOwnComputer(ORIGIN, ASK, "key");
  expect(AbortSignal.timeout).toHaveBeenCalledWith(15_000);
  timeouts[0]?.abort(new Error("timeout"));
  await expect(answer).resolves.toBeNull();
});

it("also gives up when the answer stops halfway", async () => {
  computer((response) => { response.emit("data", Buffer.from('{"half":')); });
  const answer = requestOwnComputer(ORIGIN, ASK, "key");
  timeouts[0]?.abort(new Error("timeout"));
  await expect(answer).resolves.toBeNull();
});

it("takes an answer up to its limit and refuses a longer one", async () => {
  computer((response) => { response.emit("data", Buffer.from('{"ok":true}')); response.emit("end"); });
  await expect(requestOwnComputer(ORIGIN, ASK, "key")).resolves.toEqual({ status: 200, body: { ok: true } });
  expect(request).toHaveBeenCalledWith(`${ORIGIN}/a2a/reports`, expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer key", "a2a-version": "1.0" }) }), expect.any(Function));
  computer((response) => { response.emit("data", Buffer.alloc(65 * 1024)); });
  await expect(requestOwnComputer(ORIGIN, ASK, "key")).resolves.toBeNull();
});

it("sends nothing to an address outside the tailnet", async () => {
  await expect(requestOwnComputer("https://example.com", ASK, "key")).resolves.toBeNull();
  expect(request).not.toHaveBeenCalled();
});
