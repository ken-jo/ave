// A cargo stand-in for the native-helper build scripts: records each call and writes the requested x64 binaries.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach } from "vitest";
import { writeTimedFile } from "./timed-file.js";

const SOURCE_TIME = new Date("2026-01-01T00:00:00Z");

export function windowsCargoFixture(options: {
  prefix: string;
  sources: readonly string[];
  output: (root: string, arch: string, executable?: string) => string;
  testWindow: string;
}) {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  return function fixtureRoot(built?: Date): string {
    const root = mkdtempSync(join(tmpdir(), options.prefix));
    roots.push(root);
    for (const source of options.sources) {
      writeTimedFile(root, source, SOURCE_TIME, source === "rust-toolchain.toml" ? '[toolchain]\nchannel = "1.92.0"\n' : source);
    }
    if (built) {
      for (const executable of [undefined, options.testWindow]) {
        writeTimedFile(root, relative(root, options.output(root, "x64", executable)), built, "exe");
      }
    }
    return root;
  };
}

export interface FakeCargoCall { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }

export function fakeCargo(calls: FakeCargoCall[]) {
  return ((_command: string, args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
    calls.push({ args, env: options.env });
    if (args[0] === "build") {
      const targetDir = args[args.indexOf("--target-dir") + 1] ?? "";
      for (const bin of args.flatMap((arg, index) => args[index - 1] === "--bin" ? [arg] : [])) {
        const output = join(targetDir, "x86_64-pc-windows-msvc", "release", `${bin}.exe`);
        mkdirSync(dirname(output), { recursive: true });
        writeFileSync(output, "exe");
      }
    }
    return { status: 0, error: undefined };
  }) as never;
}
