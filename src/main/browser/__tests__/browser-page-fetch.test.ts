import { beforeEach, describe, expect, it, vi } from "vitest";

const lookupMock = vi.fn<(host: string, opts: unknown) => Promise<Array<{ address: string; family: number }>>>();

vi.mock("node:dns", () => ({
  promises: {
    lookup: (host: string, opts: unknown) => lookupMock(host, opts),
  },
}));

import { executeBrowserPageFetch, BROWSER_FETCH_MAX_BODY_BYTES } from "../browser-page-fetch.js";
import type { BrowserGuest, BrowserTabRecord } from "../browser-tab-registry.js";

function fakeTab(
  url: string,
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>,
  overrides: Partial<Pick<BrowserTabRecord<BrowserGuest>, "targetKind" | "openerTabId">> = {},
): Pick<BrowserTabRecord<BrowserGuest>, "guest" | "targetKind" | "openerTabId"> {
  const guest: BrowserGuest = {
    id: 1,
    isDestroyed: () => false,
    getURL: () => url,
    getTitle: () => "App",
    ...(fetchFn ? { session: { fetch: fetchFn } } : {}),
  };
  return {
    guest,
    targetKind: overrides.targetKind ?? "embedded",
    openerTabId: overrides.openerTabId ?? null,
  };
}

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

describe("executeBrowserPageFetch", () => {
  it("executes read-only same-origin GET and HEAD with credentials: include and strips credential response headers", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const tab = fakeTab("https://app.example/dashboard", async (url, init) => {
      seen.push({ url, ...(init ? { init } : {}) });
      const resHeaders = new Headers({
        "content-type": "application/json",
        etag: '"v1"',
        "set-cookie": "sid=secret; HttpOnly",
        cookie: "sid=secret",
        authorization: "Bearer topsecret",
        "proxy-authorization": "Basic abc",
        "www-authenticate": "Bearer",
        "proxy-authenticate": "Basic",
      });
      return new Response(init?.method === "HEAD" ? null : '{"user":"alice"}', {
        status: 200,
        statusText: "OK",
        headers: resHeaders,
      });
    });

    const getRes = await executeBrowserPageFetch(tab, {
      url: "https://app.example/api/me",
      method: "GET",
      headers: { accept: "application/json" },
      approvedOrigin: "https://app.example",
      timeoutMs: 10_000,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.body).toBe('{"user":"alice"}');
    expect(getRes.truncated).toBe(false);
    expect(getRes.headers).toEqual({ "content-type": "application/json", etag: '"v1"' });
    expect(seen[0]?.init).toMatchObject({ method: "GET", credentials: "include", redirect: "manual" });

    const headRes = await executeBrowserPageFetch(tab, {
      url: "https://app.example/api/me",
      method: "HEAD",
      approvedOrigin: "https://app.example",
      timeoutMs: 10_000,
    });
    expect(headRes.body).toBe("");
    expect(seen[1]?.init?.method).toBe("HEAD");
  });

  it("refuses mutating methods cleanly without invoking session fetch", async () => {
    const fetchSpy = vi.fn<() => Promise<Response>>();
    const tab = fakeTab("https://app.example/", fetchSpy);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await expect(
        executeBrowserPageFetch(tab, {
          url: "https://app.example/api/mutate",
          method: method as unknown as "GET",
          approvedOrigin: "https://app.example",
          timeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({ code: "method-not-allowed" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses cross-origin URLs, cross-origin redirect hops, popup tabs, and private networks", async () => {
    const redirectFetch = vi.fn(async (url: string) => {
      if (url === "https://app.example/start") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      return new Response("ok", { status: 200 });
    });
    const tab = fakeTab("https://app.example/", redirectFetch);

    await expect(
      executeBrowserPageFetch(tab, {
        url: "https://other.example/api",
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "cross-origin-fetch" });

    await expect(
      executeBrowserPageFetch(tab, {
        url: "https://app.example/start",
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "cross-origin-redirect" });
    expect(redirectFetch).toHaveBeenCalledTimes(1);

    await expect(
      executeBrowserPageFetch(fakeTab("http://127.0.0.1:8080/", redirectFetch), {
        url: "http://127.0.0.1:8080/internal",
        approvedOrigin: "http://127.0.0.1:8080",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "network-guard" });

    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(
      executeBrowserPageFetch(tab, {
        url: "https://app.example/rebind",
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "network-guard" });

    await expect(
      executeBrowserPageFetch(fakeTab("https://app.example/", redirectFetch, { targetKind: "popup" }), {
        url: "https://app.example/api",
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "popup-disallowed" });
    await expect(
      executeBrowserPageFetch(fakeTab("https://app.example/", redirectFetch, { openerTabId: "tab-0" }), {
        url: "https://app.example/api",
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "popup-disallowed" });
  });

  it("follows same-origin redirect hops, rejects forbidden request headers, bounds body bytes, and fails cleanly if session fetch is missing", async () => {
    const hopFetch = vi.fn(async (url: string) => {
      if (url === "https://app.example/r1") {
        return new Response(null, { status: 302, headers: { location: "/r2" } });
      }
      return new Response("x".repeat(BROWSER_FETCH_MAX_BODY_BYTES + 2_048), { status: 200 });
    });
    const tab = fakeTab("https://app.example/", hopFetch);
    const res = await executeBrowserPageFetch(tab, {
      url: "https://app.example/r1",
      approvedOrigin: "https://app.example",
      timeoutMs: 10_000,
    });
    expect(hopFetch).toHaveBeenCalledTimes(2);
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.body, "utf8")).toBe(BROWSER_FETCH_MAX_BODY_BYTES);

    await expect(
      executeBrowserPageFetch(tab, {
        url: "https://app.example/api",
        headers: { Cookie: "manual=1" },
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "forbidden-fetch-header" });

    await expect(
      executeBrowserPageFetch(fakeTab("https://app.example/"), {
        url: "https://app.example/api",
        approvedOrigin: "https://app.example",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "browser-fetch-unavailable" });
  });
});
