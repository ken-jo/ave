// Owner decisions 2026-12-21: a host-followed redirect to an approved background destination skips the URL-tail credential, length and opaque-payload screens.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionManager } from "../permission-manager.js";
import { EffectBoundaryDeniedError, gateMutatingEffect, runWithEffectGateContext } from "../effect-enforcement.js";

const ASSET = "https://release-assets.example.com/asset/292087234";
const JWT_URL = `${ASSET}?sp=r&se=2026-12-21T02%3A51%3A04Z&jwt=eyJhbGciOiJIUzI1NiJ9.eyJwYXRoIjoiYXNzZXQifQ.c2lnbmF0dXJlLXZhbHVl`;
const LONG_URL = `${ASSET}?${Array.from({ length: 90 }, (_, i) => `p${i}=v`).join("&")}`;
const BLOB_URL = `${ASSET}?skoid=96c2d410-5711-43a1-aedd-ab1947aa7ab0`;
// The shape of a real signed release-asset Location: identifier UUIDs, a base64 signature and a JWT, past 512 characters.
const RELEASE_ASSET_QUERY = "sp=r&sv=2018-11-09&sr=b&spr=https&se=2026-12-21T02%3A51%3A04Z"
  + "&rscd=attachment%3B+filename%3Dffmpeg-N-127021-ge0c94b2d1c-win64-lgpl-shared.zip&rsct=application%2Foctet-stream"
  + "&skoid=96c2d410-5711-43a1-aedd-ab1947aa7ab0&sktid=398a6654-997b-47e9-b12b-9515b896b4de"
  + "&skt=2026-12-21T01%3A50%3A50Z&ske=2026-12-21T02%3A51%3A04Z&sks=b&skv=2018-11-09"
  + "&sig=c2lnbmF0dXJlLXZhbHVlLWZvci10ZXN0aW5nLW9ubHkxMjM0NTY%3D"
  + "&jwt=eyJhbGciOiJIUzI1NiJ9.eyJwYXRoIjoiYXNzZXQifQ.c2lnbmF0dXJlLXZhbHVl"
  + "&response-content-disposition=attachment%3B%20filename%3Dffmpeg-N-127021-ge0c94b2d1c-win64-lgpl-shared.zip"
  + "&response-content-type=application%2Foctet-stream";
const RELEASE_URL = `${ASSET}/cdcab4cc-0fa3-44c5-ba81-d09b2305204a?${RELEASE_ASSET_QUERY}`;

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function hop(url: string, options: { serverRedirect?: boolean; inScope?: boolean; toolCall?: boolean; verdicts?: string[] } = {}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ave-redirect-screen-"));
  dirs.push(dir);
  const permissionManager = new PermissionManager(join(dir, "permissions.json"));
  const check = permissionManager.checkDetailed.bind(permissionManager);
  vi.spyOn(permissionManager, "checkDetailed").mockImplementation((...args: Parameters<typeof check>) => {
    const result = check(...args);
    options.verdicts?.push(result.reasonCode ?? result.decision);
    return result;
  });
  const frame = options.toolCall ? { headless: false, toolName: "tool" } : { headless: false, standalone: true as const, toolName: "background" };
  return runWithEffectGateContext(frame, () => gateMutatingEffect({
    pluginId: "plugin-a", methodPath: "hostFetch", effect: "read", target: new URL(url).origin,
    input: [url, { method: "GET", body: undefined, headers: [], credentialAttached: false }],
    approvalGate: (async () => { throw new Error("no card outside a tool call"); }) as never,
    permissionManager, standaloneScope: () => options.inScope ?? true,
    ...(options.serverRedirect ? { serverRedirect: true } : {}),
  }));
}

describe("server-issued redirect egress screen", () => {
  it("lets a server redirect carrying a signed token reach an approved destination in the background", async () => {
    await expect(hop(JWT_URL, { serverRedirect: true })).resolves.toBeUndefined();
  });

  it("still refuses the same token in a URL the plugin built", async () => {
    await expect(hop(JWT_URL)).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });

  it("still refuses a server redirect outside the approved background scope", async () => {
    await expect(hop(JWT_URL, { serverRedirect: true, inScope: false })).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });

  it("keeps screening a server redirect inside a tool call", async () => {
    const verdicts: string[] = [];
    await expect(hop(JWT_URL, { serverRedirect: true, toolCall: true, verdicts })).rejects.toThrow();
    expect(verdicts).toEqual(["exfiltration-guardrail"]);
  });

  it("lets an oversized tail through on a server redirect but not on a plugin URL", async () => {
    expect(new URL(LONG_URL).search.length).toBeGreaterThan(512);
    await expect(hop(LONG_URL, { serverRedirect: true })).resolves.toBeUndefined();
    await expect(hop(LONG_URL)).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });

  it("lets the real signed release-asset shape through on a server redirect", async () => {
    expect(RELEASE_URL.length).toBeGreaterThan(512);
    await expect(hop(RELEASE_URL, { serverRedirect: true })).resolves.toBeUndefined();
    await expect(hop(RELEASE_URL)).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });

  it("keeps the opaque-payload screen on a URL the plugin built", async () => {
    await expect(hop(BLOB_URL, { serverRedirect: true })).resolves.toBeUndefined();
    await expect(hop(BLOB_URL)).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });
});
