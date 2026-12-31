import { describe, expect, it } from "vitest";
import { runBoundedProbe } from "../bounded-probe.js";

const options = {
  timeout: 5_000, maxBytes: 16, windowsHide: true,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", PROBE_VALUE: "ok" },
};

describe("short host queries", () => {
  it("rejects a bare program before looking at PATH", () => {
    expect(() => runBoundedProbe("node", [], options)).toThrow("absolute path");
  });

  it("preserves the query environment, literal arguments and untrimmed output", async () => {
    const args = ["-e", "console.log(process.env.PROBE_VALUE,process.argv[1])", "a & b"];
    await expect(runBoundedProbe(process.execPath, args, options)).resolves.toBe("ok a & b\n");
  });

  it("does not return partial stdout on a failing exit or an output overflow", async () => {
    const failed = ["-e", "console.log('partial'); process.exitCode = 7"];
    await expect(runBoundedProbe(process.execPath, failed, options)).rejects.toMatchObject({ code: 7 });
    const large = ["-e", "console.log('x'.repeat(17))"];
    await expect(runBoundedProbe(process.execPath, large, options)).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  });

  it("forwards cancellation to the query", async () => {
    const signal = AbortSignal.abort();
    await expect(runBoundedProbe(process.execPath, ["-e", ""], { ...options, signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});
