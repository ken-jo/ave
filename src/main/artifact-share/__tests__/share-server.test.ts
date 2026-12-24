import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadAllLocaleMessages, translate } from "../../../i18n/index.js";
import type { ArtifactShareContent, ArtifactShareMode } from "../../../shared/artifact-share.js";
import { checkShareStart } from "../share-input.js";
import { startShareServer } from "../share-server.js";

const PUBLIC = "https://made-up.example";
const SECRET_TITLE = "Quarterly secret title";
const SECRET_TEXT = "Only for invited eyes";
const HTML: ArtifactShareContent = { kind: "html", html: `<p>${SECRET_TEXT}</p><script>document.title</script>` };

beforeAll(() => loadAllLocaleMessages());

interface Answer { status: number; headers: IncomingHttpHeaders; body: string }

async function share(mode: ArtifactShareMode, { content = HTML, endsAt = Date.now() + 60_000 }: { content?: ArtifactShareContent; endsAt?: number } = {}) {
  const checked = checkShareStart({ mode, minutes: 60, title: SECRET_TITLE, content });
  if (!checked) throw new Error("not shareable");
  const onTooManyWrongNumbers = vi.fn();
  const server = await startShareServer({ mode, document: checked.document, onTooManyWrongNumbers });
  onTestFinished(() => server.close());
  const link = server.open(PUBLIC, endsAt);
  const base = new URL(link).pathname;
  const ask = (path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<Answer>((resolve, reject) => {
      const sent = httpRequest({ host: "127.0.0.1", port: server.port, path, method, headers: { host: "made-up.example", ...headers } }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
      });
      sent.on("error", reject);
      sent.end(body);
    });
  const enter = (typed: string, headers: Record<string, string> = {}) =>
    ask(base, { method: "POST", headers: { origin: PUBLIC, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ n: typed }).toString() });
  const wrong = String((Number(server.number ?? 0) + 1) % 1_000_000).padStart(6, "0");
  return { server, link, base, ask, enter, wrong, onTooManyWrongNumbers };
}

function cookieFrom(answer: Answer): string {
  return answer.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

describe("a private share", () => {
  it("makes a new six-digit number and a new unguessable path each time, and the link has no number", async () => {
    const shares = [await share("private"), await share("private"), await share("private")];
    for (const { server, link } of shares) {
      expect(server.number).toMatch(/^\d{6}$/u);
      expect(new URL(link).pathname).toMatch(/^\/s\/[\w-]{32}\/$/u);
      expect(link).not.toContain(server.number);
    }
    expect(new Set(shares.map(({ link }) => link)).size).toBe(3);
    expect(new Set(shares.map(({ server }) => server.number)).size).toBeGreaterThan(1);
  });

  it("gives nothing of the artifact away before the right number", async () => {
    const { base, ask, enter, wrong } = await share("private");
    const answers = [await ask(base), await ask(`${base}page`), await enter(wrong), await enter("12"), await ask(base, { headers: { cookie: "__Secure-ave-share=guess" } })];
    expect(answers.map(({ status }) => status)).toEqual([200, 403, 403, 400, 200]);
    for (const answer of answers) {
      const whole = JSON.stringify(answer);
      expect(whole).not.toContain(SECRET_TITLE);
      expect(whole).not.toContain(SECRET_TEXT);
      expect(answer.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("opens with the right number, pasted with a space too, and keeps a session cookie", async () => {
    const { server, base, ask, enter } = await share("private");
    const number = server.number as string;
    const entered = await enter(` ${number.slice(0, 3)} ${number.slice(3)} `);
    expect(entered).toMatchObject({ status: 303, headers: { location: base } });
    const set = entered.headers["set-cookie"]?.[0] ?? "";
    expect(set).toMatch(new RegExp(`; Path=${base}; HttpOnly; Secure; SameSite=Lax$`, "u"));
    expect(set).not.toMatch(/Max-Age|Expires|Domain/iu);
    expect(set).not.toContain(number);
    const cookie = cookieFrom(entered);
    expect((await ask(base, { headers: { cookie } })).body).toContain(SECRET_TITLE);
    expect((await ask(`${base}page`, { headers: { cookie } })).body).toContain(SECRET_TEXT);
    expect((await ask(`${base}page`)).status).toBe(403);
  });

  it("does not accept the cookie of an earlier share", async () => {
    const first = await share("private");
    const cookie = cookieFrom(await first.enter(first.server.number as string));
    const second = await share("private");
    expect((await second.ask(`${second.base}page`, { headers: { cookie } })).status).toBe(403);
  });

  it("counts wrong numbers for the whole share and closes at the tenth, for the right number and open visitors too", async () => {
    const { server, base, ask, enter, wrong, onTooManyWrongNumbers } = await share("private");
    const cookie = cookieFrom(await enter(server.number as string));
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      expect((await enter(wrong, { "x-forwarded-for": `203.0.113.${attempt}` })).status).toBe(403);
    }
    expect(onTooManyWrongNumbers).not.toHaveBeenCalled();
    expect((await enter(wrong, { "x-forwarded-for": "203.0.113.200" })).status).toBe(410);
    await vi.waitFor(() => expect(onTooManyWrongNumbers).toHaveBeenCalledTimes(1));
    expect((await enter(server.number as string)).status).toBe(410);
    expect((await ask(`${base}page`, { headers: { cookie } })).status).toBe(410);
  });

  it("does not count what is not six digits", async () => {
    const { enter, onTooManyWrongNumbers, server } = await share("private");
    for (let attempt = 0; attempt < 12; attempt += 1) expect((await enter("abc")).status).toBe(400);
    expect(onTooManyWrongNumbers).not.toHaveBeenCalled();
    expect((await enter(server.number as string)).status).toBe(303);
  });

  it("takes the number only from its own page, never from another site or the artifact", async () => {
    const { server, enter } = await share("private");
    for (const origin of ["https://evil.example", "null"]) expect((await enter(server.number as string, { origin })).status).toBe(403);
  });

  it("asks in Korean or English by the browser's language, in a field a phone shows digits for", async () => {
    const { base, ask } = await share("private");
    const page = async (language: string) => (await ask(base, { headers: { "accept-language": language } })).body;
    expect(await page("ko-KR,ko;q=0.9,en;q=0.8")).toContain(translate("ko", "artifactShareVisitor.hint"));
    expect(await page("en-US,ko;q=0.5")).toContain(translate("en", "artifactShareVisitor.hint"));
    expect(await page("fr")).toContain(translate("en", "artifactShareVisitor.hint"));
    expect(await page("ko")).toMatch(/name="viewport"[^>]*width=device-width/u);
    expect(await page("ko")).toContain('inputmode="numeric"');
    expect(await page("ko")).not.toContain("maxlength");
  });
});

describe("a public share", () => {
  it("shows the artifact without a number", async () => {
    const { server, base, ask } = await share("public");
    expect(server.number).toBeUndefined();
    expect((await ask(base)).body).toContain(SECRET_TITLE);
    expect((await ask(`${base}page`)).body).toContain(SECRET_TEXT);
    expect((await ask(base, { method: "POST", body: "n=123456" })).status).toBe(405);
  });

  it("answers for one artifact only: no other path, no listing, no traversal", async () => {
    const { base, ask } = await share("public");
    for (const path of ["/", "/s/", base.slice(0, -1), `${base}page/`, `${base}../`, `${base}..%2f..%2fpackage.json`, `${base}page?x=1`, "/api/health", "/etc/passwd", `/s/${"A".repeat(32)}/page`]) {
      const answer = await ask(path);
      expect(answer.status, path).toBe(404);
      expect(answer.body, path).toBe("");
    }
  });

  it("only reads", async () => {
    const { base, ask } = await share("public");
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await ask(`${base}page`, { method })).status, method).toBe(405);
    const head = await ask(`${base}page`, { method: "HEAD" });
    expect(head).toMatchObject({ status: 200, body: "" });
    expect(Number(head.headers["content-length"])).toBeGreaterThan(0);
  });

  it("answers only for the public host", async () => {
    const { base, ask, server } = await share("public");
    for (const host of [`127.0.0.1:${server.port}`, "localhost", "evil.example"]) expect((await ask(base, { headers: { host } })).status, host).toBe(421);
  });

  it("is closed from its end time on, whatever the timers did", async () => {
    const { base, ask } = await share("public", { endsAt: Date.now() - 1 });
    expect(await ask(base)).toMatchObject({ status: 410, body: "" });
  });

  it("keeps the artifact's script in a frame of its own, away from our page and the network", async () => {
    const { base, ask } = await share("public");
    const shell = await ask(base);
    expect(shell.body).toMatch(/<iframe src="page"[^>]* sandbox="allow-scripts"/u);
    expect(shell.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(shell.headers["content-security-policy"]).not.toContain("script-src");
    const policy = String((await ask(`${base}page`)).headers["content-security-policy"]);
    expect(policy).toMatch(/^sandbox allow-scripts; default-src 'none'/u);
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toMatch(/allow-same-origin|connect-src|https?:/u);
  });

  it.each<[string, ArtifactShareContent]>([
    ["markdown", { kind: "markdown", html: `<h1>${SECRET_TEXT}</h1>` }],
    ["a picture", { kind: "image", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
  ])("runs no script in %s", async (_name, content) => {
    const { base, ask } = await share("public", { content });
    expect((await ask(base)).body).toContain('sandbox=""');
    expect((await ask(`${base}page`)).headers["content-security-policy"]).toMatch(/^sandbox; default-src 'none'; style-src/u);
  });

  it("is not stored, indexed or passed on as a referrer", async () => {
    const { base, ask } = await share("public");
    for (const path of [base, `${base}page`, "/"]) {
      expect((await ask(path)).headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow", "x-content-type-options": "nosniff" });
    }
  });
});

describe("bounds", () => {
  it("refuses an oversized form and oversized headers", async () => {
    const { base, enter, ask } = await share("private");
    expect((await enter("1".repeat(5_000))).status).toBe(413);
    expect((await ask(base, { headers: { "x-filler": "a".repeat(20_000) } })).status).toBe(431);
  });

  it("holds a limited number of connections", async () => {
    const { server } = await share("private");
    let refused = 0;
    const sockets = Array.from({ length: 80 }, () => connect(server.port, "127.0.0.1").on("error", () => undefined).on("close", () => { refused += 1; }));
    onTestFinished(() => { for (const socket of sockets) socket.destroy(); });
    await vi.waitFor(() => expect(refused).toBeGreaterThanOrEqual(16), 5_000);
  });

  it("listens on loopback only and is gone after close", async () => {
    const { server, ask, base } = await share("public");
    await server.close();
    await expect(ask(base)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe("what may be shared", () => {
  const valid = { mode: "private", minutes: 60, title: "Page", content: HTML };
  it.each<[string, unknown]>([
    ["another mode", { ...valid, mode: "everyone" }],
    ["an own duration", { ...valid, minutes: 100_000 }],
    ["a picture from an address", { ...valid, content: { kind: "image", dataUrl: "https://example.com/a.png" } }],
    ["a picture that closes its tag", { ...valid, content: { kind: "image", dataUrl: 'data:image/png;base64,AA"><script>' } }],
    ["a path", { ...valid, content: { kind: "file", path: "C:\\Users\\alice\\a.html" } }],
    ["too much", { ...valid, content: { ...HTML, html: "a".repeat(15 * 1024 * 1024) } }],
    ["nothing", null],
  ])("refuses %s", (_name, input) => {
    expect(checkShareStart(input)).toBeNull();
  });

  it("paints the look of the app behind the page it frames", async () => {
    const { base, ask } = await share("public", { content: { ...HTML, themeTokens: { background: "210 20% 8%", colorScheme: "dark" } } });
    expect((await ask(base)).body).toMatch(/iframe\{[^}]*color-scheme:dark;background:hsl\(210 20% 8%\);\}/u);
  });

  it("escapes a title made of markup", async () => {
    const checked = checkShareStart({ ...valid, mode: "public", title: '"><script>alert(1)</script>' });
    const server = await startShareServer({ mode: "public", document: checked?.document as NonNullable<typeof checked>["document"], onTooManyWrongNumbers: () => undefined });
    onTestFinished(() => server.close());
    const base = new URL(server.open(PUBLIC, Date.now() + 60_000)).pathname;
    const body = await new Promise<string>((resolve, reject) => {
      httpRequest({ host: "127.0.0.1", port: server.port, path: base, headers: { host: "made-up.example" } }, (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => resolve(text));
      }).on("error", reject).end();
    });
    expect(body).not.toContain("<script>");
  });
});
