// Owner decision 2026-12-21: a host-followed redirect to an approved background destination skips only the URL-tail credential and length screens.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionManager } from "../permission-manager.js";
import { EffectBoundaryDeniedError, gateMutatingEffect, runWithEffectGateContext } from "../effect-enforcement.js";

const ASSET = "https://release-assets.example.com/asset/292087234";
const JWT_URL = `${ASSET}?sp=r&se=2026-12-21T02%3A51%3A04Z&jwt=eyJhbGciOiJIUzI1NiJ9.eyJwYXRoIjoiYXNzZXQifQ.c2lnbmF0dXJlLXZhbHVl`;
const LONG_URL = `${ASSET}?${Array.from({ length: 90 }, (_, i) => `p${i}=v`).join("&")}`;
const BLOB_URL = `${ASSET}?skoid=96c2d410-5711-43a1-aedd-ab1947aa7ab0`;

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function hop(url: string, options: { serverRedirect?: boolean; inScope?: boolean } = {}): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ave-redirect-screen-"));
  dirs.push(dir);
  const permissionManager = new PermissionManager(join(dir, "permissions.json"));
  return runWithEffectGateContext({ headless: false, standalone: true, toolName: "background" }, () => gateMutatingEffect({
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

  it("lets an oversized tail through on a server redirect but not on a plugin URL", async () => {
    expect(new URL(LONG_URL).search.length).toBeGreaterThan(512);
    await expect(hop(LONG_URL, { serverRedirect: true })).resolves.toBeUndefined();
    await expect(hop(LONG_URL)).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });

  it("keeps the opaque-payload screen on a server redirect", async () => {
    await expect(hop(BLOB_URL, { serverRedirect: true })).rejects.toBeInstanceOf(EffectBoundaryDeniedError);
  });
});
