import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generate } from "../../scripts/perf/transcript-scale/fixture.js";
import { measureReader } from "../../scripts/perf/transcript-scale/reader.js";
import { useTempDirs } from "../../src/__tests__/test-helpers.js";

vi.mock("../../scripts/perf/transcript-scale/fixture.js", () => ({ generate: vi.fn() }));
vi.mock("../../scripts/perf/transcript-scale/reader.js", () => ({ measureReader: vi.fn() }));

describe("transcript reader benchmark", () => {
  const makeDir = useTempDirs("reader-parent-");
  const argv = process.argv;

  afterEach(() => {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    vi.resetModules();
  });

  function runReader(temp: string, ...args: string[]) {
    const path = relative(process.cwd(), temp);
    for (const key of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(key, path);
    vi.stubEnv("AVE_HOME", undefined);
    process.argv = [...argv.slice(0, 2), ...args];
    vi.spyOn(console, "log").mockImplementation(() => {});
    return import("../../scripts/perf/bench-transcript-reader.js");
  }

  it("generates an absolute reader home under a relative TMPDIR", async () => {
    const temp = makeDir();
    vi.mocked(measureReader).mockResolvedValue({ bounded: true, bytes: 0, expected: 0, samples: [] });
    await runReader(temp);
    const [home] = vi.mocked(generate).mock.calls[0];
    expect(isAbsolute(home)).toBe(true);
    expect(dirname(home)).toBe(temp);
    expect(process.env.AVE_HOME).toBe(home);
    expect(existsSync(home)).toBe(false);
  });

  it.each(["SIGINT", "SIGTERM"] as const)("removes only the generated reader home on %s", async signal => {
    const temp = makeDir();
    const sentinel = join(temp, "sentinel");
    writeFileSync(sentinel, "keep");
    const before = process.listeners(signal);
    vi.mocked(measureReader).mockImplementation(async home => {
      writeFileSync(join(home, "fixture"), "transcript");
      const interrupt = process.listeners(signal).find(listener => !before.includes(listener));
      if (!interrupt) throw new Error("Missing interrupt handler");
      interrupt(signal);
      return { bounded: true, bytes: 0, expected: 0, samples: [] };
    });
    await expect(runReader(temp)).rejects.toThrow(signal);
    const [home] = vi.mocked(generate).mock.calls[0];
    expect(existsSync(home)).toBe(false);
    expect(readFileSync(sentinel, "utf8")).toBe("keep");
    expect(process.listeners(signal)).toEqual(before);
  });

  it("keeps a supplied reader fixture when measurement fails", async () => {
    const temp = makeDir();
    const file = join(temp, "fixture");
    writeFileSync(file, "keep");
    vi.mocked(measureReader).mockRejectedValue(new Error("read failed"));
    await expect(runReader(temp, `--fixture=${temp}`)).rejects.toThrow("read failed");
    expect(generate).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe("keep");
  });
});
