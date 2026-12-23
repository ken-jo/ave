import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SENTINEL_COOKIE = "SENTINEL_COOKIE_9F8E7D6C";

const lookupMock = vi.fn<(host: string, opts: unknown) => Promise<Array<{ address: string; family: number }>>>();
const connectLog: Array<{ host: string; port: number }> = [];
const interceptState: { refuseNext: boolean; onConnect?: () => void } = {
  refuseNext: false,
};

let server: Server;
const serverPort = 8080;
let requestHandler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => {
  res.writeHead(200);
  res.end("ok");
};
const activeStreams = new Set<Duplex>();

function decorateSocketStream(stream: Duplex, remotePort: number, localPort: number): Socket {
  const socketLike = stream as unknown as Record<string, unknown>;
  socketLike.remoteAddress = "127.0.0.1";
  socketLike.remoteFamily = "IPv4";
  socketLike.remotePort = remotePort;
  socketLike.localAddress = "127.0.0.1";
  socketLike.localPort = localPort;
  socketLike.setTimeout = () => stream;
  socketLike.setNoDelay = () => stream;
  socketLike.setKeepAlive = () => stream;
  socketLike.ref = () => stream;
  socketLike.unref = () => stream;
  socketLike.destroySoon = () => {
    stream.end();
    return stream;
  };
  socketLike.address = () => ({ address: "127.0.0.1", family: "IPv4", port: localPort });
  return stream as unknown as Socket;
}

vi.mock("node:dns", () => ({
  promises: {
    lookup: (host: string, opts: unknown) => lookupMock(host, opts),
  },
}));

vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return {
    ...actual,
    connect: ((...args: Parameters<typeof actual.connect>) => {
      const first = args[0] as unknown;
      if (typeof first === "object" && first !== null) {
        const opts = first as { host?: unknown; port?: unknown };
        if (opts.host === "93.184.216.34" || opts.host === "93.184.216.35") {
          const reqPort = typeof opts.port === "number" ? opts.port : 80;
          const reqHost = opts.host;
          connectLog.push({ host: reqHost, port: reqPort });
          const [rawClient, rawServer] = duplexPair();
          const clientSocket = decorateSocketStream(rawClient, reqPort, 55000);
          const serverSocket = decorateSocketStream(rawServer, 55000, reqPort);
          activeStreams.add(rawClient);
          activeStreams.add(rawServer);
          rawClient.once("close", () => activeStreams.delete(rawClient));
          rawServer.once("close", () => activeStreams.delete(rawServer));
          const fail = interceptState.refuseNext;
          interceptState.refuseNext = false;
          queueMicrotask(() => {
            if (fail) {
              const err = Object.assign(new Error(`connect ECONNREFUSED ${reqHost}:${reqPort}`), { code: "ECONNREFUSED" });
              clientSocket.destroy(err);
              return;
            }
            server.emit("connection", serverSocket);
            interceptState.onConnect?.();
            clientSocket.emit("connect");
          });
          return clientSocket;
        }
      }
      return actual.connect(...(args as [never]));
    }) as typeof actual.connect,
  };
});

import { BROWSER_FETCH_MAX_BODY_BYTES, executeBrowserPageFetch } from "../browser-page-fetch.js";
import type { BrowserGuest, BrowserTabRecord } from "../browser-tab-registry.js";

beforeAll(() => {
  server = createServer((req, res) => requestHandler(req, res));
});

afterAll(async () => {
  for (const stream of activeStreams) stream.destroy();
  server.close();
});

interface FakeSessionOptions {
  proxy?: string | ((url: string) => Promise<string>);
  cookies?: Array<{ name: string; value: string }>;
  missingSession?: boolean;
}

function fakeTab(
  url: string,
  options: FakeSessionOptions = {},
  tabOverrides: Partial<Pick<BrowserTabRecord<BrowserGuest>, "targetKind" | "openerTabId">> = {},
): {
  tab: Pick<BrowserTabRecord<BrowserGuest>, "guest" | "targetKind" | "openerTabId">;
  cookieCalls: string[];
  proxyCalls: string[];
  cookieStore: Array<{ name: string; value: string }>;
} {
  const cookieCalls: string[] = [];
  const proxyCalls: string[] = [];
  const cookieStore = [...(options.cookies ?? [{ name: "sid", value: SENTINEL_COOKIE }])];

  const session = options.missingSession
    ? undefined
    : {
        resolveProxy: async (targetUrl: string) => {
          proxyCalls.push(targetUrl);
          if (typeof options.proxy === "function") return options.proxy(targetUrl);
          return options.proxy ?? "DIRECT";
        },
        cookies: {
          get: async (filter: { url: string }) => {
            cookieCalls.push(filter.url);
            return cookieStore.map((entry) => ({ ...entry }));
          },
        },
      };

  const guest: BrowserGuest = {
    id: 1,
    isDestroyed: () => false,
    getURL: () => url,
    getTitle: () => "App",
    ...(session ? { session } : {}),
  };

  return {
    tab: {
      guest,
      targetKind: tabOverrides.targetKind ?? "embedded",
      openerTabId: tabOverrides.openerTabId ?? null,
    },
    cookieCalls,
    proxyCalls,
    cookieStore,
  };
}

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  connectLog.length = 0;
  interceptState.refuseNext = false;
  requestHandler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  };
});

describe("executeBrowserPageFetch", () => {
  it("rechecks document authority after connecting, before sending an HTTP request", async () => {
    const origin = "http://app.example:8080";
    const { tab } = fakeTab(origin);
    let live = true;
    let requests = 0;
    requestHandler = (_req, res) => { requests++; res.end("unexpected"); };
    interceptState.onConnect = () => { live = false; };
    try {
      await expect(executeBrowserPageFetch(tab, {
        url: origin, method: "GET", approvedOrigin: origin, timeoutMs: 5000,
        assertAuthorized: () => { if (!live) throw new Error("document changed"); },
      })).rejects.toThrow("document changed");
      expect(requests).toBe(0);
    } finally {
      delete interceptState.onConnect;
    }
  });

  it("asks core after connecting, then checks the document again before sending", async () => {
    const origin = "http://app.example:8080";
    const { tab } = fakeTab(origin);
    let requests = 0;
    requestHandler = (_req, res) => { requests++; res.end("unexpected"); };
    const options = { url: origin, method: "GET" as const, approvedOrigin: origin, timeoutMs: 5000 };
    let connected = false;
    interceptState.onConnect = () => { connected = true; };
    try {
      await expect(executeBrowserPageFetch(tab, { ...options, checkBeforeExchange: async () => {
        expect(connected).toBe(true);
        throw new Error("grant revoked");
      } })).rejects.toThrow("grant revoked");
      let live = true;
      await expect(executeBrowserPageFetch(tab, { ...options,
        checkBeforeExchange: async () => { live = false; },
        assertAuthorized: () => { if (!live) throw new Error("document changed"); },
      })).rejects.toThrow("document changed");
      expect(requests).toBe(0);
    } finally {
      delete interceptState.onConnect;
    }
  });

  it("redacts reflected cookie values from the status, headers and body", async () => {
    const origin = "http://app.example:8080";
    const { tab } = fakeTab(origin, { cookies: [{ name: "sid", value: SENTINEL_COOKIE }] });
    requestHandler = (req, res) => {
      const reflected = req.headers.cookie ?? "";
      res.writeHead(200, reflected, { "x-echo": reflected });
      res.end(reflected);
    };
    const output = await executeBrowserPageFetch(tab, { url: origin, method: "GET", approvedOrigin: origin, timeoutMs: 5000 });
    expect(JSON.stringify(output)).not.toContain(SENTINEL_COOKIE);
    for (const field of [output.body, output.statusText, output.headers["x-echo"]]) expect(field).toContain("sid=[redacted]");
  });

  it("redacts a reflected cookie across the byte cutoff without exposing the lookahead", async () => {
    const origin = "http://app.example:8080";
    const { tab } = fakeTab(origin);
    requestHandler = (_req, res) => {
      const prefix = SENTINEL_COOKIE + "x".repeat(BROWSER_FETCH_MAX_BODY_BYTES - SENTINEL_COOKIE.length - 12);
      res.write(prefix + SENTINEL_COOKIE.slice(0, 12));
      res.end(`${SENTINEL_COOKIE.slice(12)}private-tail`);
    };
    const output = await executeBrowserPageFetch(tab, { url: origin, method: "GET", approvedOrigin: origin, timeoutMs: 5000 });
    expect(output.truncated).toBe(true);
    expect(output.body).not.toContain(SENTINEL_COOKIE.slice(0, 8));
    expect(output.body).not.toContain("private-tail");
    expect(output.body.endsWith("[redacted]")).toBe(true);
    expect(Buffer.byteLength(output.body)).toBeLessThanOrEqual(BROWSER_FETCH_MAX_BODY_BYTES);
  });

  it("executes read-only GET and HEAD on pinned public sockets, attaches host cookies outbound only, strips credential headers, and leaves the cookie jar unchanged", async () => {
    const seen: Array<{ method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders }> = [];
    requestHandler = (req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, {
        "content-type": "application/json",
        etag: '"v1"',
        "set-cookie": "sid=rotated; HttpOnly",
        cookie: "sid=leaked",
        authorization: "Bearer topsecret",
        "proxy-authorization": "Basic abc",
        "www-authenticate": "Bearer",
        "proxy-authenticate": "Basic",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end('{"user":"alice"}');
      }
    };

    const { tab, cookieCalls, proxyCalls, cookieStore } = fakeTab(`http://app.example:${serverPort}/dashboard`);
    const origin = `http://app.example:${serverPort}`;

    const getRes = await executeBrowserPageFetch(tab, {
      url: `${origin}/api/me`,
      method: "GET",
      headers: { accept: "application/json" },
      approvedOrigin: origin,
      timeoutMs: 10_000,
    });

    expect(getRes.status).toBe(200);
    expect(getRes.body).toBe('{"user":"alice"}');
    expect(getRes.truncated).toBe(false);
    expect(getRes.headers).toMatchObject({ "content-type": "application/json", etag: '"v1"' });
    for (const stripped of ["set-cookie", "cookie", "authorization", "proxy-authorization", "www-authenticate", "proxy-authenticate"]) {
      expect(getRes.headers).not.toHaveProperty(stripped);
    }
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.headers.cookie).toBe(`sid=${SENTINEL_COOKIE}`);
    expect(seen[0]?.headers.accept).toBe("application/json");
    expect(proxyCalls).toEqual([`${origin}/api/me`]);
    expect(cookieCalls).toEqual([`${origin}/api/me`]);
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(connectLog).toEqual([{ host: "93.184.216.34", port: serverPort }]);
    expect(JSON.stringify(getRes)).not.toContain(SENTINEL_COOKIE);
    expect(cookieStore).toEqual([{ name: "sid", value: SENTINEL_COOKIE }]);

    const headRes = await executeBrowserPageFetch(tab, {
      url: `${origin}/api/me`,
      method: "HEAD",
      approvedOrigin: origin,
      timeoutMs: 10_000,
    });
    expect(headRes.body).toBe("");
    expect(seen[1]?.method).toBe("HEAD");
    expect(lookupMock).toHaveBeenCalledTimes(2);
  });

  it("refuses mutating methods and non-allowlisted request headers before touching network or cookies", async () => {
    const { tab, cookieCalls, proxyCalls } = fakeTab(`http://app.example:${serverPort}/`);
    const origin = `http://app.example:${serverPort}`;

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      await expect(
        executeBrowserPageFetch(tab, {
          url: `${origin}/api/mutate`,
          method: method as unknown as "GET",
          approvedOrigin: origin,
          timeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({ code: "method-not-allowed" });
    }

    const badHeadersList: Array<Record<string, string>> = [
      { Cookie: "manual=1" },
      { Authorization: "Bearer x" },
      { "X-HTTP-Method-Override": "DELETE" },
      { "x-method-override": "POST" },
      { "Content-Type": "application/json" },
      { "X-Custom-Header": "val" },
      { "Sec-Fetch-Site": "same-origin" },
      { "Proxy-Authorization": "Basic 123" },
    ];
    for (const badHeader of badHeadersList) {
      await expect(
        executeBrowserPageFetch(tab, {
          url: `${origin}/api/me`,
          headers: badHeader,
          approvedOrigin: origin,
          timeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({ code: "forbidden-fetch-header" });
    }

    expect(connectLog).toEqual([]);
    expect(proxyCalls).toEqual([]);
    expect(cookieCalls).toEqual([]);
  });

  it("refuses cross-origin URLs, cross-origin redirects without fetching hop-2 cookies, popup tabs, and private/mixed DNS answers", async () => {
    const origin = `http://app.example:${serverPort}`;
    requestHandler = (req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { location: "https://evil.example/steal" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    };

    const { tab, cookieCalls, proxyCalls } = fakeTab(`${origin}/`);

    await expect(
      executeBrowserPageFetch(tab, {
        url: `https://other.example:${serverPort}/api`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "cross-origin-fetch" });
    expect(cookieCalls).toEqual([]);

    await expect(
      executeBrowserPageFetch(tab, {
        url: `${origin}/start`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "cross-origin-redirect" });
    expect(connectLog).toHaveLength(1);
    expect(cookieCalls).toEqual([`${origin}/start`]);
    expect(proxyCalls).toEqual([`${origin}/start`]);
    cookieCalls.length = 0;

    await expect(
      executeBrowserPageFetch(fakeTab("http://127.0.0.1:8080/").tab, {
        url: "http://127.0.0.1:8080/internal",
        approvedOrigin: "http://127.0.0.1:8080",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "network-guard" });

    lookupMock.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    await expect(
      executeBrowserPageFetch(tab, {
        url: `${origin}/mixed`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "network-guard" });
    expect(connectLog).toHaveLength(1);

    lookupMock.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(
      executeBrowserPageFetch(tab, {
        url: `${origin}/rebind`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "network-guard" });
    expect(connectLog).toHaveLength(1);

    await expect(
      executeBrowserPageFetch(fakeTab(`${origin}/`, {}, { targetKind: "popup" }).tab, {
        url: `${origin}/api`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "popup-disallowed" });
    await expect(
      executeBrowserPageFetch(fakeTab(`${origin}/`, {}, { openerTabId: "tab-0" }).tab, {
        url: `${origin}/api`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "popup-disallowed" });
  });

  it("refuses any non-DIRECT or failing proxy route fail-closed without connecting or reading cookies", async () => {
    const origin = `http://app.example:${serverPort}`;
    for (const proxy of [
      "PROXY proxy.internal:8080; DIRECT",
      "HTTPS proxy.internal:443",
      "SOCKS5 127.0.0.1:1080",
      "DIRECT_UNKNOWN foo",
      "",
    ]) {
      const { tab, cookieCalls } = fakeTab(`${origin}/`, { proxy });
      await expect(
        executeBrowserPageFetch(tab, {
          url: `${origin}/api/me`,
          approvedOrigin: origin,
          timeoutMs: 10_000,
        }),
      ).rejects.toMatchObject({ code: "proxy-disallowed" });
      expect(cookieCalls).toEqual([]);
    }

    // The agent reads what works instead.
    const { tab: proxiedTab } = fakeTab(`${origin}/`, { proxy: "PROXY proxy.internal:3128" });
    await expect(executeBrowserPageFetch(proxiedTab, { url: `${origin}/api/me`, approvedOrigin: origin, timeoutMs: 10_000 }))
      .rejects.toThrow(/does not go through a proxy.*browser\.navigate\(\).*browser\.readText\(\)/u);

    const { tab: rejectingTab, cookieCalls: rejectingCookieCalls } = fakeTab(`${origin}/`, {
      proxy: async () => {
        throw new Error("proxy resolver crashed");
      },
    });
    await expect(
      executeBrowserPageFetch(rejectingTab, {
        url: `${origin}/api/me`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "proxy-disallowed" });
    expect(rejectingCookieCalls).toEqual([]);
    expect(connectLog).toEqual([]);
  });

  it("follows same-origin redirects cleanly, checks assertAuthorized on every hop, bounds body bytes, and fails clearly when session is unavailable", async () => {
    const origin = `http://app.example:${serverPort}`;
    requestHandler = (req, res) => {
      if (req.url === "/r1") {
        res.writeHead(302, { location: "/r2" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(BROWSER_FETCH_MAX_BODY_BYTES + 2_048));
    };

    const { tab, cookieCalls } = fakeTab(`${origin}/`);
    const res = await executeBrowserPageFetch(tab, {
      url: `${origin}/r1`,
      approvedOrigin: origin,
      timeoutMs: 10_000,
    });
    expect(connectLog).toHaveLength(2);
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(cookieCalls).toEqual([`${origin}/r1`, `${origin}/r2`]);
    expect(res.finalUrl).toBe(`${origin}/r2`);
    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.body, "utf8")).toBe(BROWSER_FETCH_MAX_BODY_BYTES);

    // Losing authorization between hop 1 and hop 2 aborts before hop 2 lookup, cookie read, or socket connect.
    let revokedAfterHop1 = false;
    requestHandler = (req, res) => {
      if (req.url === "/r1") {
        revokedAfterHop1 = true;
        res.writeHead(302, { location: "/r2" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("should not reach hop 2");
    };
    const { tab: revokedTab, cookieCalls: revokedCookies } = fakeTab(`${origin}/`);
    await expect(
      executeBrowserPageFetch(revokedTab, {
        url: `${origin}/r1`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
        assertAuthorized: () => {
          if (revokedAfterHop1) {
            throw new Error("grant revoked before redirect hop 2");
          }
        },
      }),
    ).rejects.toThrow("grant revoked before redirect hop 2");
    expect(revokedCookies).toEqual([`${origin}/r1`]);
    expect(connectLog).toHaveLength(3);

    await expect(
      executeBrowserPageFetch(fakeTab(`${origin}/`, { missingSession: true }).tab, {
        url: `${origin}/api`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "browser-fetch-unavailable" });
  });

  it("never exposes sentinel cookie values in HTTP errors, socket failures, redirect failures, or egress blocks", async () => {
    const origin = `http://app.example:${serverPort}`;
    const { tab } = fakeTab(`${origin}/`);

    requestHandler = (_req, res) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("upstream internal error");
    };
    const errResponse = await executeBrowserPageFetch(tab, {
      url: `${origin}/err`,
      approvedOrigin: origin,
      timeoutMs: 10_000,
    });
    expect(errResponse.status).toBe(500);
    expect(JSON.stringify(errResponse)).not.toContain(SENTINEL_COOKIE);

    interceptState.refuseNext = true;
    let socketErr: unknown;
    try {
      await executeBrowserPageFetch(tab, {
        url: `${origin}/socket-fail`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      });
    } catch (caught) {
      socketErr = caught;
    }
    expect(socketErr).toBeInstanceOf(Error);
    expect((socketErr as Error).message).not.toContain(SENTINEL_COOKIE);

    requestHandler = (_req, res) => {
      res.writeHead(302, { location: "/next?token=sk-ant-api03-0123456789abcdefghijklmnopqrstuvwxyz" });
      res.end();
    };
    let egressErr: unknown;
    try {
      await executeBrowserPageFetch(tab, {
        url: `${origin}/egress-redirect`,
        approvedOrigin: origin,
        timeoutMs: 10_000,
      });
    } catch (caught) {
      egressErr = caught;
    }
    expect(egressErr).toBeInstanceOf(Error);
    expect((egressErr as Error).message).toContain("egress");
    expect((egressErr as Error).message).not.toContain(SENTINEL_COOKIE);
  });
});
