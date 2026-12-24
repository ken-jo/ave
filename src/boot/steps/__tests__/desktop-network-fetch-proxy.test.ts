import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ request: vi.fn(), fetch: vi.fn() }));
vi.mock("electron", () => ({ net: { request: electron.request, fetch: electron.fetch } }));

import { createDesktopNetworkFetch } from "../desktop-network-fetch.js";

/** The sign-in request; `answers`: what the test makes it do once sent. */
class FakeRequest extends EventEmitter {
  aborted = false;
  end() {}
  abort() { this.aborted = true; }
}

let requests: FakeRequest[];
beforeEach(() => {
  requests = [];
  electron.request.mockReset().mockImplementation(() => { const request = new FakeRequest(); requests.push(request); return request; });
  electron.fetch.mockReset().mockImplementation(async () => new Response("ok"));
});
afterEach(() => { vi.useRealTimers(); });

function fixture() {
  const refused = new Error("the proxy did not accept the user name or password");
  const proxy = {
    version: 1,
    credentials: async () => ({ username: "u", password: "p" }),
    rejectRemembered: vi.fn(async () => refused),
    attach: (_request: unknown, _refused: unknown, onAsked?: () => void) => { asked.push(() => onAsked?.()); },
  };
  const asked: Array<() => void> = [];
  return { proxy, asked, refused, networkFetch: createDesktopNetworkFetch(proxy).networkFetch };
}
const sent = async (count: number) => { await vi.waitFor(() => expect(requests).toHaveLength(count)); return requests[count - 1]; };

it("ends only the wait of the caller that gave up; the others share one sign-in", async () => {
  const { networkFetch } = fixture();
  const stop = new AbortController();
  const first = networkFetch("https://a.test/1", { signal: stop.signal });
  const second = networkFetch("https://b.test/2");
  const request = await sent(1);
  stop.abort(new Error("given up"));
  await expect(first).rejects.toThrow("given up");
  request.emit("response");
  expect((await second).status).toBe(200);
  expect(requests).toHaveLength(1);
  expect(electron.fetch).toHaveBeenCalledOnce();
});

it("does not wait for a sign-in that never ends", async () => {
  vi.useFakeTimers();
  const { networkFetch } = fixture();
  const answer = networkFetch("https://a.test/1");
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await answer).status).toBe(200);
  expect(requests[0].aborted).toBe(true);
});

it("takes a 407 after a sign-in as a refused password and does not send it again", async () => {
  const { proxy, asked, refused, networkFetch } = fixture();
  const first = networkFetch("https://a.test/1");
  const request = await sent(1);
  asked[0]();
  request.emit("response");
  await first;
  electron.fetch.mockResolvedValueOnce(new Response(null, { status: 407 }));
  await expect(networkFetch("https://a.test/2")).rejects.toBe(refused);
  expect(proxy.rejectRemembered).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(1);
});

it("signs in on a 407 when the earlier address was an exception and nothing was asked", async () => {
  const { proxy, networkFetch } = fixture();
  const first = networkFetch("https://exception.test/1");
  (await sent(1)).emit("response");
  await first;
  electron.fetch.mockResolvedValueOnce(new Response(null, { status: 407 }));
  const second = networkFetch("https://a.test/2");
  (await sent(2)).emit("response");
  expect((await second).status).toBe(200);
  expect(proxy.rejectRemembered).not.toHaveBeenCalled();
});
