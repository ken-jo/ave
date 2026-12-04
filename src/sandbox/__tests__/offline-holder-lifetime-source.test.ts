import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("gives both offline holder backends one owner for cleanup and quarantine", () => {
  const source = readFileSync(new URL("../wrap-bundled-command.ts", import.meta.url), "utf8");
  const mac = source.indexOf("export async function spawnSeatbeltOfflineHolder");
  const linux = source.indexOf("export async function spawnLinuxOfflineHolder");
  const end = source.indexOf("export function __resetOfflineHolderQuarantineForTest");
  expect(mac).toBeGreaterThan(0);
  expect(linux).toBeGreaterThan(mac);
  expect(end).toBeGreaterThan(linux);

  for (const backend of [source.slice(mac, linux), source.slice(linux, end)]) {
    expect(backend).toContain("return startOfflineHolder(");
    expect(backend).not.toMatch(/quarantinedOfflineHolders\.add|\brelease:/u);
  }
});
