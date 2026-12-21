import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { holdPosixHelper } from "../posix-helper-process.js";

const { access, close, bytes } = vi.hoisted(() => ({ access: vi.fn(), close: vi.fn(), bytes: Buffer.from("helper") }));
vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(),
  realpathSync: { native: (path: string) => path },
  openSync: () => 4, closeSync: close, readFileSync: () => bytes, writeFileSync: vi.fn(), accessSync: access,
  fstatSync: () => ({ isFile: () => true, size: bytes.length }), lstatSync: () => ({ size: bytes.length }),
}));

const platform = process.platform;
const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
const digest = createHash("sha256").update(bytes).digest("hex");

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function kernel(seals: number, error = 0) {
  Object.defineProperty(process, "platform", { value: "linux" });
  const create = vi.fn((_name: string, flags: number) => error && (flags & 16) ? -1 : 5);
  const fcntl = vi.fn((_fd: number, op: number) => op === 1033 ? 0 : seals);
  vi.spyOn(ffi, "errno").mockReturnValue(error);
  vi.spyOn(ffi, "load").mockReturnValue({
    func: (name: string) => name.includes("memfd_create") ? create : fcntl,
  } as unknown as ReturnType<typeof ffi.load>);
  return { create, fcntl };
}

it.each([15, 47, 63])("requests executable memory and retains all image seals with mask %i", seals => {
  const { create, fcntl } = kernel(seals);
  holdPosixHelper("/helper", digest, false).close();
  expect(create).toHaveBeenCalledWith("ave-core", 19);
  expect(fcntl).toHaveBeenCalledWith(5, 1033, "int", 15);
  expect(access).toHaveBeenCalledWith("/proc/self/fd/5", constants.X_OK);
});

it("retries only when the kernel rejects the new flag as invalid", () => {
  const { create } = kernel(15, 22);
  holdPosixHelper("/helper", digest, false).close();
  expect(create.mock.calls.map(([, flags]) => flags)).toEqual([19, 3]);
});

it("propagates a policy refusal without retrying", () => {
  const { create } = kernel(15, 13);
  expect(() => holdPosixHelper("/helper", digest, false)).toThrow(/create helper/);
  expect(create).toHaveBeenCalledTimes(1);
});

it.each([-1, 39])("rejects failed or incomplete seal readback %i", seals => {
  kernel(seals);
  expect(() => holdPosixHelper("/helper", digest, false)).toThrow(/seal helper/);
  expect(close).toHaveBeenCalledWith(5);
});

it("closes a sealed non-executable image on an older kernel", () => {
  kernel(15, 22);
  access.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("Not executable"); });
  expect(() => holdPosixHelper("/helper", digest, false)).toThrow(/Not executable/);
  expect(close).toHaveBeenCalledWith(5);
});
