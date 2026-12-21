import { expect } from "vitest";
import type { registerAveHomeTrustFixture } from "../../../shared/__tests__/ave-home-trust-fixture.js";
import { MemoryManager } from "../../memory-manager.js";

type TrustFixture = Pick<ReturnType<typeof registerAveHomeTrustFixture>, "home" | "boot">;

/** A fresh home whose manifest is active, with the store's default documents approved, as after a first attended boot. */
export function trustedMemoryStore({ home, boot }: TrustFixture): { dir: string; manager: MemoryManager } {
  const dir = home();
  expect(boot(dir).pending).toBe(false);
  const manager = new MemoryManager({ aveDir: dir });
  manager.load();
  return { dir, manager };
}
