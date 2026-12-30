import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../tool-timeout-policy.js";

vi.unmock("../windows-boot-path-facts.js");

it.skipIf(process.platform !== "win32").each(["expiry", "close failures"] as const)(
  "retires the native desktop lease on %s",
  async scenario => {
    const directory = mkdtempSync(join(tmpdir(), "ave-facts-expiry-"));
    const entry = join(directory, "worker.mjs");
    const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
    const koffi: typeof import("koffi") = createRequire(import.meta.url)("koffi");
    const load = koffi.load;
    const kernel = load("kernel32.dll");
    const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(intptr_t, uint32_t)");
    const close = kernel.func("int __stdcall CloseHandle(intptr_t)");
    const inspect = kernel.func("int __stdcall GetHandleInformation(intptr_t, _Out_ uint32_t *)");
    let retainedJob: number | bigint | undefined;
    const attempts: Array<{ handle: number | bigint; exitStatus: number }> = [];
    let processHandle: number | bigint | undefined;
    let inputHandle: number | bigint | undefined;
    let outputHandle: number | bigint | undefined;
    const terminate = vi.fn();
    const loadSpy = vi.spyOn(koffi, "load").mockImplementation((...args) => {
      const library = load(...args);
      const bind = library.func.bind(library);
      Object.defineProperty(library, "func", {
        value: (signature: string) => {
          const fn = bind(signature);
          if (signature.includes("TerminateJobObject(")) return terminate.mockImplementation(fn);
          if (!signature.includes("CloseHandle(")) return fn;
          return (handle: number | bigint) => {
            if (processHandle === undefined) return fn(handle);
            attempts.push({ handle, exitStatus: wait(processHandle, 0) });
            if (scenario === "close failures" && attempts.length === 1) {
              retainedJob = handle;
              return 0;
            }
            const closed = fn(handle);
            // Release the output handle before reporting its injected failure.
            if (scenario === "close failures" && handle === outputHandle) return 0;
            return closed;
          };
        },
      });
      return library;
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    try {
      buildSync({
        entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"],
        outfile: entry,
        bundle: true,
        platform: "node",
        format: "esm",
        packages: "external",
        banner: { js: `import { createRequire as createFixtureRequire } from "node:module"; const require = createFixtureRequire(${JSON.stringify(resolve("package.json"))});` },
      });
      const jobs = await import("../../main/windows-paths/path-facts-job.js");
      const start = vi.spyOn(jobs, "startWindowsBootPathFactsProcess");
      const facts = await import("../windows-boot-path-facts.js");
      const args = ["--pin", directory];
      const stop = () => facts.stopWindowsRuntimePathFacts(new AbortController().signal);
      try {
        await facts.withWindowsBootPathFacts(entry, async () => {
          const reply = await facts.inspectWindowsBootPaths(helper, args, 1024 * 1024, performance.now() + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
            new AbortController().signal, Buffer.from, () => helper);
          expect(reply).toBeInstanceOf(Buffer);
        }, () => ({ home: directory, rootIdentity: "fixture-root" }));
        const child = start.mock.results[0]?.value as import("../../main/windows-paths/path-facts-job.js").WindowsBootPathFactsProcess | undefined;
        if (!child) throw new Error("Native path facts fixture could not start");
        processHandle = child.handles.process;
        inputHandle = child.handles.input;
        outputHandle = child.handles.output;
        expect(wait(processHandle, 0)).toBe(258);

        if (scenario === "expiry") {
          facts.activateWindowsDesktopPathFacts();
          const elapsed = vi.spyOn(performance, "now").mockReturnValueOnce(performance.now() + 10_020);
          expect(wait(processHandle, 0)).toBe(258);
          expect(attempts).toHaveLength(0);
          const identify = vi.fn(() => helper);
          expect(facts.withWindowsDesktopPathFacts(() =>
            facts.readWindowsDesktopPathFacts(helper, args, 1024 * 1024, Buffer.from, identify))).toBeUndefined();
          expect(identify).not.toHaveBeenCalled();
          elapsed.mockRestore();
          await stop();
        } else {
          await expect(stop()).rejects.toMatchObject({
            name: "AggregateError",
            errors: [
              expect.objectContaining({ message: expect.stringContaining("job could not be closed") }),
              expect.objectContaining({ message: expect.stringContaining("handle could not be closed") }),
            ],
          });
        }
        expect(terminate).not.toHaveBeenCalled();
        expect(attempts[0]?.exitStatus).toBe(258);
        expect(attempts.find(attempt => attempt.handle === inputHandle)?.exitStatus).toBe(scenario === "expiry" ? 0 : 258);
        expect(attempts.find(attempt => attempt.handle === outputHandle)?.exitStatus).toBe(0);
        if (scenario === "close failures") {
          expect(retainedJob).toBeDefined();
          expect(inspect(retainedJob, [0])).toBe(1);
        }
        expect(attempts).toHaveLength(7);
        expect(new Set(attempts.map(attempt => attempt.handle)).size).toBe(attempts.length);
      } finally {
        await stop().catch(() => {});
        start.mockRestore();
      }
    } finally {
      if (retainedJob !== undefined) close(retainedJob);
      loadSpy.mockRestore();
      warning.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
