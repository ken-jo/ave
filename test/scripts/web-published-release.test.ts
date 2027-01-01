import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishedRelease } from "../../scripts/lib/published-release.mjs";
import { publishedReleases, type Release } from "../../web/lib/changelog.js";

// The answer of GitHub is handed in: no test here needs the network.

const listed = ["v0.18.0", "v0.17.10", "v0.17.3", "v0.17.0"].map((name): Release => ({ id: name, name, date: "", blocks: [] }));
const shown = (published: string | undefined) => publishedReleases(listed, published).map((r) => r.name);

describe("the releases the site shows", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("leaves out what is newer than the newest published release", () => {
    expect(shown("v0.17.3")).toEqual(["v0.17.3", "v0.17.0"]);
    expect(shown("v0.17.10")).toEqual(["v0.17.10", "v0.17.3", "v0.17.0"]);
  });

  it("shows every listed release when the top one is published, or a later one that the file does not name", () => {
    expect(shown("v0.18.0")).toEqual(listed.map((r) => r.name));
    expect(shown("v0.18.1")).toEqual(listed.map((r) => r.name));
  });

  it("stops without a published release, and when none of the listed ones is published", () => {
    for (const published of [undefined, "", "latest", "0.18.0", "v0.18.0-beta.1"]) expect(() => shown(published)).toThrow("AVE_PUBLISHED_RELEASE must name the newest published release");
    expect(() => shown("v0.16.0")).toThrow("CHANGELOG.md lists no release up to v0.16.0");
  });

  it("takes the published release from the build", async () => {
    // The module finds the changelog from web/, where the site is built.
    vi.spyOn(process, "cwd").mockReturnValue(resolve("web"));
    vi.resetModules();
    const { listedReleases, releases } = await import("../../web/lib/changelog.js");
    const all = listedReleases().map((r) => r.name);
    vi.stubEnv("AVE_PUBLISHED_RELEASE", "v0.17.0");
    expect(releases().map((r) => r.name)).toEqual(all.slice(all.indexOf("v0.17.0")));
    vi.stubEnv("AVE_PUBLISHED_RELEASE", undefined);
    expect(() => releases()).toThrow("AVE_PUBLISHED_RELEASE");
    vi.stubEnv("NODE_ENV", "development");
    expect(releases().map((r) => r.name)).toEqual(all);
  });

  it("reads the changelog on the site only through the published list", () => {
    expect(readFileSync("web/components/home.tsx", "utf8")).not.toContain("listedReleases");
    expect(readFileSync("web/components/changelog.tsx", "utf8")).toContain("const all = releases();");
  });
});

describe("the question to GitHub", () => {
  const ask = (answer: () => Promise<Response>, token?: string) => {
    const fetch = vi.fn<typeof globalThis.fetch>(answer);
    return { fetch, release: publishedRelease({ repository: "ken-jo/ave", token, fetch }) };
  };
  const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  it("asks for the newest published release, with the token when there is one", async () => {
    const { fetch, release } = ask(json({ tag_name: "v0.17.3", draft: false, prerelease: false }), "read-only");
    await expect(release).resolves.toBe("v0.17.3");
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.github.com/repos/ken-jo/ave/releases/latest");
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer read-only" });
    const without = ask(json({ tag_name: "v0.17.3", draft: false, prerelease: false }));
    await without.release;
    expect(without.fetch.mock.calls[0]?.[1]?.headers).not.toHaveProperty("authorization");
  });

  it.each<[string, () => Promise<Response>, string]>([
    ["no connection", async () => { throw new TypeError("fetch failed"); }, "fetch failed"],
    ["an error", json({ message: "rate limit" }, 403), "HTTP 403"],
    ["no release yet", json({ message: "Not Found" }, 404), "HTTP 404"],
    ["no JSON", async () => new Response("<html>"), "the answer is not JSON"],
    ["a draft", json({ tag_name: "v0.18.0", draft: true, prerelease: false }), "names no published version"],
    ["a pre-release", json({ tag_name: "v0.18.0", draft: false, prerelease: true }), "names no published version"],
    ["another tag", json({ tag_name: "nightly", draft: false, prerelease: false }), "names no published version"],
  ])("ends the build on %s", async (_name, answer, why) => {
    const { release } = ask(answer);
    await expect(release).rejects.toThrow(why);
    await expect(release).rejects.toThrow("The site is not built");
  });
});
