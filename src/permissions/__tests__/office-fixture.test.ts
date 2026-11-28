import { beforeEach, expect, it, vi } from "vitest";
import { selectOfficeFixture } from "../../__tests__/support/office-fixture.js";

const executables = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async (original) => ({
  ...await original<typeof import("node:fs")>(),
  statSync: (path: string) => ({ isFile: () => executables.has(path) }),
  accessSync: () => undefined,
}));

const LOCAL_OFFICE = "/usr/local/bin/soffice";
const PACKAGE_OFFICE = "/usr/lib/libreoffice/program/soffice";

beforeEach(() => { executables.clear(); });

it("selects the pinned package executable in required mode even when a PATH installation exists", () => {
  executables.add(LOCAL_OFFICE).add(PACKAGE_OFFICE);
  expect(selectOfficeFixture(true)).toBe(PACKAGE_OFFICE);
});

it("fails in required mode when only a PATH installation exists", () => {
  executables.add(LOCAL_OFFICE);
  expect(() => selectOfficeFixture(true)).toThrow(/pinned package/u);
});

it("discovers a PATH installation in optional mode", () => {
  expect(selectOfficeFixture(false)).toBeNull();
  executables.add(LOCAL_OFFICE);
  expect(selectOfficeFixture(false)).toBe(LOCAL_OFFICE);
});
