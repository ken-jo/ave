import { describe, expect, it } from "vitest";
import { readRepoFile } from "./test-helpers.js";

describe("boot web fetch wiring regression guards", () => {
  it("keeps builtin web_fetch on the single-hop Electron transport", async () => {
    const bootToolsSource = readRepoFile("src/boot/tools.ts");
    const webFetchSource = readRepoFile("src/tools/web-fetch.ts");

    // The SSRF guard needs each redirect hop returned by the transport.
    expect(bootToolsSource).toContain("createWebFetchTool(singleHopNetworkFetch)");
    expect(webFetchSource).toContain(
      "export function createWebFetchTool(singleHopFetch: typeof fetch)",
    );
    expect(webFetchSource).toContain("fetchImpl: singleHopFetch,");
  });
});
