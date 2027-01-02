import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFeatureNamespace } from "../../../main/storage/feature-namespace.js";
import type { LocalModelStatus, LocalModelStatusResult } from "../../../shared/local-models.js";
import { LocalModels } from "../local-models.js";

vi.mock("node:dns", () => ({ promises: { lookup: async () => [{ address: "93.184.216.34", family: 4 }] } }));

const GIB = 1024 ** 3;
const NAME = "hf.co/maker/judge-GGUF:latest";

/** Answers for the list host, by path. */
let hub: Record<string, unknown>;
let hubCalls: { url: URL; init: RequestInit }[];
let server: ReturnType<typeof createServer>;
let address: string;
let installed: string[];
let calls: { path: string; method: string; body: Record<string, unknown> }[];
let onPull: (response: ServerResponse, request: IncomingMessage) => void;
let folder: string;

const line = (response: ServerResponse, value: unknown) => response.write(`${JSON.stringify(value)}\n`);
const finish = (response: ServerResponse) => {
  line(response, { status: "pulling manifest" });
  line(response, { status: "pulling a", digest: "sha256:a", total: 900, completed: 900 });
  line(response, { status: "pulling b", digest: "sha256:b", total: 100, completed: 100 });
  line(response, { status: "success" });
  installed.push(NAME);
  response.end();
};

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "ave-local-models-"));
  installed = [];
  calls = [];
  hubCalls = [];
  onPull = finish;
  hub = {
    "/api/models": [
      { id: "maker/judge-GGUF", downloads: 5, gated: false, tags: ["gguf", "license:apache-2.0"] },
      { id: "maker/stub", downloads: 99, gated: false, tags: ["testing"] },
      { id: "maker/closed", downloads: 9, gated: "manual", tags: [] },
      { id: "maker/other-files", downloads: 7, gated: false, tags: [] },
      { id: "../up", downloads: 100, gated: false, tags: [] },
    ],
    "/v2/maker/judge-GGUF/manifests/latest": { layers: [{ size: 900 }, { size: 90 }], config: { size: 10 } },
  };
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => { text += chunk; });
    request.on("end", () => {
      const path = request.url ?? "";
      const body = text ? JSON.parse(text) as Record<string, unknown> : {};
      calls.push({ path, method: request.method ?? "", body });
      if (path === "/api/pull") return onPull(response, request);
      if (path === "/api/tags") return response.end(JSON.stringify({ models: installed.map((name) => ({ name })) }));
      if (path === "/api/show") return response.end(JSON.stringify({ capabilities: ["decision"] }));
      installed = installed.filter((name) => name !== body.model);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(folder, { recursive: true, force: true });
});

function make(options: Partial<ConstructorParameters<typeof LocalModels>[0]> = {}) {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "huggingface.co") return await fetch(input, init);
    hubCalls.push({ url, init: init ?? {} });
    return url.pathname in hub ? Response.json(hub[url.pathname]) : new Response("", { status: 400 });
  };
  return new LocalModels({
    fetchImpl, baseUrl: () => address, store: openFeatureNamespace("local-models", folder, { role: "ordinary" }),
    modelsFolder: join(folder, "not", "made", "yet"), memoryBytes: 16 * GIB, ...options,
  });
}
const statusOf = (result: LocalModelStatusResult): LocalModelStatus => {
  if (!result.ok) throw new Error(result.error);
  return result.status;
};
const settled = (models: LocalModels) => vi.waitFor(async () => {
  const { download } = statusOf(await models.status());
  expect(download?.state).not.toBe("running");
  return download;
});
const pulls = () => calls.filter(({ path }) => path === "/api/pull");

describe("the models that can be downloaded", () => {
  it("backs up unreadable rows before pruning removed downloads", async () => {
    const dir = join(folder, "local-models");
    mkdirSync(dir);
    const path = join(dir, "downloads.json");
    const kept = { name: NAME, job: "decision", bytes: 123, safeguardsRemoved: false };
    const original = JSON.stringify({ models: [kept, { ...kept, name: "gone" }, { job: "bad" }] });
    writeFileSync(path, original);
    installed.push(NAME);
    expect(statusOf(await make().status()).owned).toEqual([kept]);
    expect(readFileSync(`${path}.damaged.bak`, "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ models: [kept] });
  });

  it("lists what the local server can use, with the size of all its files, and says who needs approval", async () => {
    const result = await make().offers("decision");
    expect(result).toMatchObject({ ok: true, models: [
      { repo: "maker/closed", gated: true, bytes: null, licence: null },
      { repo: "maker/judge-GGUF", name: NAME, bytes: 1000, licence: "apache-2.0", downloads: 5 },
    ] });
  });

  it("keeps a model without its safeguards in its place and says so", async () => {
    hub["/api/models"] = [
      { id: "maker/open", downloads: 9, tags: ["abliterated"] }, { id: "maker/judge-GGUF", downloads: 5, tags: [] }, { id: "maker/judge-Uncensored", downloads: 1, tags: [] },
    ];
    for (const repo of ["maker/open", "maker/judge-Uncensored"]) hub[`/v2/${repo}/manifests/latest`] = hub["/v2/maker/judge-GGUF/manifests/latest"];
    expect(await make().offers("decision")).toMatchObject({ ok: true, models: [
      { repo: "maker/open", safeguardsRemoved: true }, { repo: "maker/judge-GGUF", safeguardsRemoved: false }, { repo: "maker/judge-Uncensored", safeguardsRemoved: true },
    ] });
  });

  it("sends nothing but the query, and asks again only when told to", async () => {
    const models = make();
    await models.offers("decision");
    const asked = hubCalls.length;
    await models.offers("decision");
    expect(hubCalls).toHaveLength(asked);
    await models.offers("decision", true);
    expect(hubCalls.length).toBeGreaterThan(asked);
    for (const { init } of hubCalls) {
      expect(init.headers).toEqual({ Accept: "application/json", "User-Agent": "Ave", "Accept-Language": "en" });
      expect(init).toMatchObject({ method: "GET", credentials: "omit" });
      expect(init.body).toBeUndefined();
    }
    expect(calls).toEqual([]);
  });

  it("reports a failed refresh instead of the list it had", async () => {
    const models = make();
    await models.offers("decision");
    hub = {};
    await expect(models.offers("decision", true)).resolves.toEqual({ ok: false, error: "unreachable" });
  });
});

describe("a list with a gap", () => {
  it("keeps the other models when one size cannot be read, and cuts an endless licence", async () => {
    const models = make({ fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v2/maker/large/manifests/latest") throw new Error("connection lost");
      if (url.pathname === "/api/models") return Response.json([
        { id: "maker/large", downloads: 9, tags: [] }, { id: "maker/judge-GGUF", downloads: 5, tags: [`license:${"x".repeat(500)}`] },
      ]);
      return Response.json(hub[url.pathname]);
    } });
    await expect(models.offers("decision")).resolves.toMatchObject({ ok: true, models: [
      { repo: "maker/large", gated: false, bytes: null }, { repo: "maker/judge-GGUF", bytes: 1000, licence: "x".repeat(60) },
    ] });
    await expect(models.start("maker/large", "decision")).resolves.toEqual({ ok: false, error: "invalid-args" });
  });
});

describe("a download", () => {
  it("runs through the local server, counts all its files and is then known as downloaded here", async () => {
    const models = make();
    await models.offers("decision");
    expect(statusOf(await models.start("maker/judge-GGUF", "decision")).download).toMatchObject({ bytes: 1000 });
    await expect(settled(models)).resolves.toMatchObject({ state: "done", doneBytes: 1000, fits: true });
    expect(pulls().map(({ body }) => body)).toEqual([{ model: NAME, stream: true }]);
    expect(statusOf(await make().status()).owned).toEqual([{ name: NAME, job: "decision", bytes: 1000, safeguardsRemoved: false }]);
  });

  it("says when the model cannot do the job it was downloaded for", async () => {
    const models = make();
    await models.offers("embedding");
    await models.start("maker/judge-GGUF", "embedding");
    await expect(settled(models)).resolves.toMatchObject({ state: "done", fits: false });
  });

  it("remembers what only the tags said about a model", async () => {
    hub["/api/models"] = [{ id: "maker/judge-GGUF", downloads: 5, tags: ["abliterated"] }];
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await settled(models);
    expect(statusOf(await make().status()).owned).toMatchObject([{ name: NAME, safeguardsRemoved: true }]);
  });

  it("leaves a model the person already had theirs", async () => {
    installed = [NAME];
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await expect(settled(models)).resolves.toMatchObject({ state: "done" });
    expect(statusOf(await models.status()).owned).toEqual([]);
  });

  it("forgets a model removed elsewhere, so one the person gets again there is theirs", async () => {
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await settled(models);
    installed = [];
    expect(statusOf(await models.status()).owned).toEqual([]);
    installed = [NAME];
    expect(statusOf(await models.status()).owned).toEqual([]);
  });

  it.each([{}, null, { models: null }])("keeps its records when the server answers %j instead of a list", async (answer) => {
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await settled(models);
    const odd = make({ fetchImpl: async () => Response.json(answer) });
    expect(statusOf(await odd.status())).toMatchObject({ server: "not-running", owned: [{ name: NAME }] });
    expect(statusOf(await models.status()).owned).toHaveLength(1);
  });

  it("is finished, with its use unknown, when the server says nothing more after it", async () => {
    const answers = make();
    const models = make({ fetchImpl: async (input, init) => {
      if (String(input).endsWith("/api/show")) throw new Error("connection lost");
      const url = new URL(String(input));
      return url.hostname === "huggingface.co" ? Response.json(hub[url.pathname]) : await fetch(input, init);
    } });
    hub = { "/api/models": [{ id: "maker/judge-GGUF", tags: [] }], "/v2/maker/judge-GGUF/manifests/latest": hub["/v2/maker/judge-GGUF/manifests/latest"] };
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    const download = await settled(models);
    expect(download?.state).toBe("done");
    expect(download).not.toHaveProperty("fits");
    expect(statusOf(await answers.status()).owned).toHaveLength(1);
  });

  it("starts only for a model that was shown", async () => {
    const models = make();
    await expect(models.start("maker/judge-GGUF", "decision")).resolves.toEqual({ ok: false, error: "invalid-args" });
    await models.offers("decision");
    await expect(models.start("maker/closed", "decision")).resolves.toEqual({ ok: false, error: "invalid-args" });
    expect(pulls()).toEqual([]);
  });

  it("does not start what this computer's memory cannot hold, nor a second one", async () => {
    const small = make({ memoryBytes: GIB });
    await small.offers("decision");
    await expect(small.start("maker/judge-GGUF", "decision")).resolves.toEqual({ ok: false, error: "too-large" });
    onPull = (response) => { line(response, { status: "pulling manifest" }); };
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await expect(models.start("maker/judge-GGUF", "decision")).resolves.toEqual({ ok: false, error: "busy" });
    await models.cancel();
  });

  it("closes the connection when the person stops it, and can start again", async () => {
    const closed = vi.fn();
    onPull = (response) => {
      response.on("close", closed);
      line(response, { status: "pulling a", digest: "sha256:a", total: 900, completed: 300 });
    };
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await vi.waitFor(async () => { expect(statusOf(await models.status()).download?.doneBytes).toBe(300); });
    await models.cancel();
    await expect(settled(models)).resolves.toMatchObject({ state: "cancelled" });
    await vi.waitFor(() => { expect(closed).toHaveBeenCalled(); });
    expect(statusOf(await models.status()).owned).toEqual([]);
    onPull = finish;
    await models.start("maker/judge-GGUF", "decision");
    await expect(settled(models)).resolves.toMatchObject({ state: "done" });
  });

  it.each([
    ["an error in the stream", (response: ServerResponse) => { line(response, { error: "no space left on device" }); response.end(); }, "no space left on device"],
    ["a stream that ends early", (response: ServerResponse) => { line(response, { status: "pulling manifest" }); response.end(); }, "the download ended early"],
    ["a refusal", (response: ServerResponse) => { response.statusCode = 404; response.end(JSON.stringify({ error: "file does not exist" })); }, "file does not exist"],
  ])("is not finished after %s", async (_name, answer, detail) => {
    onPull = answer;
    const models = make();
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await expect(settled(models)).resolves.toMatchObject({ state: "failed", detail });
    expect(statusOf(await models.status()).owned).toEqual([]);
  });
});

describe("the local server", () => {
  it("is not used when the saved address is another computer's", async () => {
    const models = make({ baseUrl: () => "http://192.168.0.9:11434/v1" });
    await models.offers("decision");
    expect(statusOf(await models.status()).server).toBe("not-local");
    await expect(models.start("maker/judge-GGUF", "decision")).resolves.toEqual({ ok: false, error: "not-local" });
  });

  it("is reported as not running when nothing answers", async () => {
    const models = make({ baseUrl: () => "http://127.0.0.1:1/v1" });
    expect(statusOf(await models.status()).server).toBe("not-running");
  });

  it("is reported as not running when its answer never ends", async () => {
    server.removeAllListeners("request");
    server.on("request", (_request, response) => { response.write('{"models":['); });
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      setTimeout(() => { controller.abort(new Error("too long")); }, 50);
      return controller.signal;
    });
    try {
      expect(statusOf(await make().status()).server).toBe("not-running");
    } finally {
      limit.mockRestore();
    }
  });

  it("tells the space left where its folder would be made", async () => {
    const { disk } = statusOf(await make().status());
    // The page writes the home folder as "~"; some machines keep their temporary folder in it.
    expect(disk?.path.replace(/^~/, () => homedir())).toBe(join(folder, "not", "made", "yet"));
    expect(disk?.freeBytes).toBeGreaterThan(0);
  });

  it("removes only what was downloaded from here", async () => {
    installed = ["mine:latest"];
    const models = make();
    await expect(models.remove("mine:latest")).resolves.toEqual({ ok: false, error: "invalid-args" });
    await models.offers("decision");
    await models.start("maker/judge-GGUF", "decision");
    await settled(models);
    expect(statusOf(await models.remove(NAME))).toMatchObject({ owned: [], installed: ["mine:latest"] });
    expect(calls.filter(({ method }) => method === "DELETE")).toEqual([{ path: "/api/delete", method: "DELETE", body: { model: NAME } }]);
  });
});
