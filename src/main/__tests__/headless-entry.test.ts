import { expect, it, vi } from "vitest";

const steps = vi.hoisted((): string[] => []);
vi.mock("../headless-runtime-identity.js", () => ({ configureHeadlessRuntimeIdentity: () => { steps.push("identity"); } }));
vi.mock("../own-chunk-lookup.js", () => ({ shortenOwnChunkLookup: (url: string) => { steps.push(`lookup ${url.endsWith("/src/")}`); } }));
vi.mock("../../headless-host.js", () => {
  steps.push("host loaded");
  return { runHeadlessHost: () => { steps.push("host run"); } };
});

it("shortens the lookup of the build's own files before the host modules load", async () => {
  await import("../../headless.js");
  expect(steps).toEqual(["identity", "lookup true", "host loaded", "host run"]);
});
