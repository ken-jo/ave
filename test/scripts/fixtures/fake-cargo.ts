// A cargo stand-in for the native-helper build scripts: records each call and writes the requested x64 binaries.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
