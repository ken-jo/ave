import { mkdir, readFile, writeFile } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { openInlineSettings } from "./inline-settings.js";
import {
  buildE2eBaseSettings,
  launchSeededElectron,
  MAIN_ENTRY,
  type SeededElectronContext,
  setWindowSize,
  teardownSeededElectron,
} from "./seeded-electron.js";

const PHONE_LOGIN = "owner@example.test";
const PHONE_ORIGIN = "https://ave-fixture.example.ts.net";
const WEB_PATH = "/tailnet/v2/web";
const COOKIE_NAME = "__Host-ave-tailnet-v2";

async function availableLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === "string") throw new Error("Fixture port is unavailable");
  return address.port;
}

interface PairingState {
  pairings: { id: string; state: string; epoch: number }[];
  shares: { id: string; pairingId: string; permission: string; state: string; epoch: number }[];
}

async function visitPhone(url: string) {
  // Use HTTP directly so the fixture can send the document-navigation metadata.
  const page = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, {
      headers: {
        "Tailscale-User-Login": PHONE_LOGIN,
        "accept-language": "en",
        "sec-fetch-site": "none",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
      signal: AbortSignal.timeout(15_000),
    }, resolve).once("error", reject);
  });
  expect(page.statusCode).toBe(200);
  expect(page.headers["content-type"]).toContain("text/html");
  const cookie = page.headers["set-cookie"]?.[0]?.split(";")[0];
  page.setEncoding("utf8");
  let html = "";
  for await (const chunk of page) html += chunk;
  const csrf = /"csrfToken":"([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
  const canControl = /"canControl":(true|false)/.exec(html)?.[1] === "true";
  return { cookie, csrf, canControl };
}

async function launchPhoneListener(bin: string, port: number): Promise<SeededElectronContext | null> {
  const ctx = await launchSeededElectron({
    mainEntry: fileURLToPath(new URL("./tailnet-phone-cli-fixture.mjs", import.meta.url)),
    historyRows: [{ role: "user", content: "Phone sharing fixture", createdAt: Date.now() }],
    sessionTitle: "Phone sharing fixture",
    settings: buildE2eBaseSettings(true, "en"),
    launchArgs: process.platform === "linux" ? ["--password-store=basic"] : [],
    launchEnv: {
      PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
      AVE_TAILNET_FIXTURE_ENTRY: MAIN_ENTRY,
      AVE_TAILNET_FIXTURE_LOGIN: PHONE_LOGIN,
      AVE_TAILNET_OBSERVER: "1",
      AVE_TAILNET_OBSERVER_AUTHORIZATION: "tailnet-identity",
      AVE_TAILNET_OBSERVER_PORT: String(port),
      AVE_TAILNET_PAIRED_SHARING: "1",
      AVE_TAILNET_CONTROLLER: "1",
      AVE_TAILNET_WEB: "1",
      AVE_TAILNET_WEB_ORIGIN: PHONE_ORIGIN,
    },
  });
  let ready = false;
  try {
    await expect.poll(async () => {
      const snapshot = await ctx.page.evaluate(async () => {
        const result = await window.aveApi.tailnetObserver.snapshot();
        if (!result.ok) throw new Error(result.error);
        return result.snapshot;
      });
      const bindConflict = snapshot.portBlock?.code === "EADDRINUSE" && snapshot.portBlock.port === port;
      ready = !bindConflict && snapshot.listeningPort === port
        && snapshot.verifiedWebOrigin === PHONE_ORIGIN && !snapshot.ownDeviceAdmission;
      return ready || bindConflict ? "settled" : snapshot;
    }, { message: "Wait for the phone listener or a reported bind conflict" }).toBe("settled");
    return ready ? ctx : null;
  } finally {
    if (!ready) await teardownSeededElectron(ctx);
  }
}

async function startPhoneFixture(bin: string) {
  // The listener requires a fixed port. Retry a reported bind collision with a new port and isolated profile.
  const attemptedPorts = new Set<number>();
  for (let attempt = 0; attempt < 3; attempt++) {
    let port = await availableLoopbackPort();
    while (attemptedPorts.has(port)) port = await availableLoopbackPort();
    attemptedPorts.add(port);
    const ctx = await launchPhoneListener(bin, port);
    if (ctx) return { ctx, port };
  }
  throw new Error("Phone listener reported EADDRINUSE on three distinct ports");
}

test("revoking a paired phone closes its stream and denies subsequent requests", async () => {
  test.setTimeout(120_000);
  const testInfo = test.info();
  const bin = testInfo.outputPath("phone-cli");
  await mkdir(bin, { recursive: true });
  // Supply a path for the desktop CLI lookup. The isolated entry intercepts execution.
  const program = process.platform === "win32" ? "tailscale.exe" : "tailscale";
  await writeFile(join(bin, program), "", { mode: 0o700 });

  const { ctx, port } = await startPhoneFixture(bin);
  const { app, page, aveHome } = ctx;
  const streamAbort = new AbortController();
  const readState = async (): Promise<PairingState> =>
    JSON.parse(await readFile(join(aveHome, "tailnet-sharing", "pairing-share.json"), "utf8")) as PairingState;
  const webUrl = `http://127.0.0.1:${port}${WEB_PATH}`;
  // Simulate the private proxy's identity header at the local listener.
  const request = (suffix: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Tailscale-User-Login", PHONE_LOGIN);
    return fetch(`${webUrl}${suffix}`, {
      ...init, headers, signal: init?.signal ?? AbortSignal.timeout(15_000),
    });
  };

  try {
    await setWindowSize(app, 1200, 860, page);
    const settings = await openInlineSettings(app, page, "remote-surfaces");
    await settings.getByTestId("connections-tab-remote").click();
    await settings.getByTestId("connection:tailnet:toggle").click();
    const access = settings.getByTestId("tailnet-access-content");

    const approvalPage = await visitPhone(webUrl);
    expect(approvalPage.csrf).toBeUndefined();
    const pending = await readState();
    expect(pending).toMatchObject({ pairings: [{ state: "pending" }], shares: [] });
    const [pairing] = pending.pairings;
    if (!pairing) throw new Error("Pending pairing was not persisted");

    await access.getByTestId("tailnet-access-pairings").getByRole("button", { name: "Activate", exact: true }).click();
    await expect(access.getByTestId("tailnet-access-create-share")).toBeEnabled();
    await expect.poll(readState).toMatchObject({ pairings: [{ id: pairing.id, state: "active" }], shares: [] });
    // The store distinguishes the waiting phases. Both guidance pages omit the CSRF bootstrap.
    const { csrf: guidanceCsrf } = await visitPhone(webUrl);
    expect(guidanceCsrf).toBeUndefined();

    await access.getByTestId("tailnet-access-create-share").click();
    // The store persists the grant before publishing it to the listener's in-memory state.
    await expect(access.getByTestId("tailnet-access-shares").getByRole("button", { name: "Revoke share", exact: true })).toBeEnabled();
    await expect.poll(readState).toMatchObject({
      pairings: [{ id: pairing.id, state: "active" }],
      shares: [{ pairingId: pairing.id, permission: "control", state: "active" }],
    });
    const [share] = (await readState()).shares;
    if (!share) throw new Error("Control share was not persisted");

    const openSession = async () => {
      const { cookie, csrf, canControl } = await visitPhone(webUrl);
      expect(canControl, "The phone document admits the confirmed control share").toBe(true);
      if (!cookie?.startsWith(`${COOKIE_NAME}=`) || !csrf) throw new Error("Control document did not issue a session cookie and CSRF token");
      return {
        cookie,
        origin: PHONE_ORIGIN,
        referer: PHONE_ORIGIN + WEB_PATH,
        "sec-fetch-site": "same-origin",
        "x-ave-tailnet-csrf": csrf,
      };
    };
    // Each denial can invalidate its cookie. Establish independently working credentials for both routes.
    const snapshotSession = await openSession();
    const commandSession = await openSession();
    expect(commandSession.cookie).not.toBe(snapshotSession.cookie);
    const beforeRevoke = await request("/snapshot", { headers: snapshotSession });
    expect(beforeRevoke.status).toBe(200);
    const snapshot = await beforeRevoke.json() as { ok: boolean; snapshot: { scope: string; cursor: number } };
    expect(snapshot).toMatchObject({ ok: true, snapshot: { scope: expect.any(String), cursor: expect.any(Number) } });
    const { scope } = snapshot.snapshot;
    const sendCommand = (id: string) => request("/commands", {
      method: "POST",
      headers: { ...commandSession, "content-type": "application/json" },
      body: JSON.stringify({ id, type: "conversation.send", input: "Record a phone command.", scope }),
    });
    const initialCommandId = "fixture-command-before-revoke";
    const commandBefore = await sendCommand(initialCommandId);
    expect(commandBefore.status).toBe(202);
    expect(await commandBefore.json()).toMatchObject({
      ok: true, accepted: true, command: { id: initialCommandId, scope },
    });
    const events = await request(`/events?scope=${encodeURIComponent(scope)}`, {
      headers: snapshotSession,
      signal: AbortSignal.any([streamAbort.signal, AbortSignal.timeout(45_000)]),
    });
    expect(events.status).toBe(200);
    const reader = events.body?.getReader();
    if (!reader) throw new Error("Phone event stream is unavailable");
    const decoder = new TextDecoder();
    let stream = "";
    while (!stream.includes(": connected")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Phone stream closed before connecting");
      stream += decoder.decode(chunk.value, { stream: true });
    }
    expect(stream).not.toContain("event: reauthorize-required");

    await access.getByTestId("tailnet-access-devices").getByRole("button", { name: "Revoke pairing", exact: true }).click();
    await expect.poll(readState).toMatchObject({
      pairings: [{ id: pairing.id, state: "revoked" }],
      shares: [{ id: share.id, pairingId: pairing.id, state: "revoked" }],
    });
    const revoked = await readState();
    expect(revoked.shares[0]?.epoch).toBeGreaterThan(share.epoch);
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      stream += decoder.decode(chunk.value, { stream: true });
    }
    expect(stream + decoder.decode()).toContain(`event: reauthorize-required\ndata: ${JSON.stringify({ scope })}\n\n`);

    const commandAfter = await sendCommand("fixture-command-after-revoke");
    const snapshotAfter = await request("/snapshot", { headers: snapshotSession });
    for (const response of [snapshotAfter, commandAfter]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(await response.json()).toMatchObject({ ok: false, error: /^web-session-(required|revoked)$/ });
    }
    await testInfo.attach("phone-revocation-evidence", {
      body: JSON.stringify({
        initialSnapshot: beforeRevoke.status, acceptedCommand: commandBefore.status, streamEvent: "reauthorize-required",
        pairingState: revoked.pairings[0]?.state, shareState: revoked.shares[0]?.state,
        refusedSnapshot: snapshotAfter.status, refusedCommand: commandAfter.status,
      }),
      contentType: "application/json",
    });
  } finally {
    streamAbort.abort();
    await teardownSeededElectron(ctx);
  }
});

test("the guide, switching off and switching on again work in one run", async () => {
  test.setTimeout(120_000);
  const bin = test.info().outputPath("phone-cli");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === "win32" ? "tailscale.exe" : "tailscale"), "", { mode: 0o700 });
  const port = await availableLoopbackPort();
  const ctx = await launchSeededElectron({
    mainEntry: fileURLToPath(new URL("./tailnet-phone-cli-fixture.mjs", import.meta.url)),
    historyRows: [{ role: "user", content: "Phone sharing fixture", createdAt: Date.now() }],
    sessionTitle: "Phone sharing fixture",
    settings: buildE2eBaseSettings(true, "en"),
    launchArgs: process.platform === "linux" ? ["--password-store=basic"] : [],
    launchEnv: {
      PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
      AVE_TAILNET_FIXTURE_ENTRY: MAIN_ENTRY,
      AVE_TAILNET_FIXTURE_LOGIN: PHONE_LOGIN,
      AVE_TAILNET_OBSERVER_PORT: String(port),
      AVE_TAILNET_WEB_ORIGIN: PHONE_ORIGIN,
    },
  });
  const webUrl = `http://127.0.0.1:${port}${WEB_PATH}`;
  try {
    await setWindowSize(ctx.app, 1200, 860, ctx.page);
    const settings = await openInlineSettings(ctx.app, ctx.page, "remote-surfaces");
    await settings.getByTestId("connections-tab-remote").click();
    await settings.getByTestId("connection:tailnet:toggle").click();
    const access = settings.getByTestId("tailnet-access-content");
    await access.getByTestId("tailnet-setup-connect").click();
    await expect(access.getByTestId("tailnet-setup-done")).toBeVisible();
    await visitPhone(webUrl);
    await access.getByTestId("tailnet-access-pairings").getByRole("button", { name: "Activate", exact: true }).click();
    await access.getByTestId("tailnet-access-create-share").click();
    await expect(access.getByTestId("tailnet-access-shares")).toBeVisible();
    expect((await visitPhone(webUrl)).canControl).toBe(true);

    await access.getByTestId("tailnet-setup-close").click();
    await expect(access).toBeHidden();
    await settings.getByTestId("connection:tailnet:toggle").click();
    await access.getByTestId("tailnet-setup-manual-toggle").click();
    await access.getByTestId("tailnet-observer-enabled").click();
    await access.getByTestId("tailnet-observer-apply").click();
    await expect.poll(() => visitPhone(webUrl).then(() => "open", () => "closed")).toBe("closed");
    await expect(access.getByTestId("tailnet-access-shares")).toHaveCount(0);
    await expect(access.getByTestId("tailnet-setup-status")).toHaveCount(0);

    await access.getByTestId("tailnet-observer-enabled").click();
    await access.getByTestId("tailnet-observer-apply").click();
    await expect.poll(() => visitPhone(webUrl).then(({ canControl }) => canControl, () => "closed")).toBe(true);
    await expect(access.getByTestId("tailnet-access-shares")).toBeVisible();
  } finally {
    await teardownSeededElectron(ctx);
  }
});
