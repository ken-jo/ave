import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { findHostProgram } from "../../shared/host-program-path.js";

const ADDRESS = "https://made-up.example";
/** What the first opening of a stand-in gets; the next one gets another. */
export const FAKE_PUBLIC_URL = "https://made-up-1.example";

interface FakeNgrokOptions {
  /** The same address at each opening. */
  readonly isAddressFixed?: boolean;
  /** False: it runs and never says that a tunnel is open. */
  readonly opens?: boolean;
  /** The number of the documented ngrok error it ends with. */
  readonly failure?: string;
  readonly exitAfterMs?: number;
  readonly startTimeoutMs?: number;
}

/** What to hand to the tunnel module in place of the user's ngrok, and what that stand-in saw. */
export async function fakeNgrok({ startTimeoutMs = 15_000, opens = true, ...behaviour }: FakeNgrokOptions = {}) {
  const node = findHostProgram("node");
  if (node === null) throw new Error("The stand-in ngrok needs node on PATH");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const directory = mkdtempSync(join(tmpdir(), "fake-ngrok-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const reportPath = join(directory, "report.json");
  const optionsPath = join(directory, "options.json");
  writeFileSync(optionsPath, JSON.stringify({ ...behaviour, opens, reportPath, publicUrl: ADDRESS }));
  const script = fileURLToPath(new URL("./fake-ngrok-program.mjs", import.meta.url));
  return {
    program: {
      executable: node,
      leadingArgs: [script, optionsPath],
      startTimeoutMs,
    },
    seen: () => JSON.parse(readFileSync(reportPath, "utf8")) as { pid: number; args: string[]; environmentNames: string[] },
  };
}

/** An ngrok the user started on their own, for another program: nothing here may end it. */
export async function independentNgrok(): Promise<number> {
  const { program, seen } = await fakeNgrok();
  const child = spawn(program.executable, [...program.leadingArgs, "http", "127.0.0.1:1"], { stdio: "ignore", windowsHide: true });
  onTestFinished(() => { child.kill("SIGKILL"); });
  return vi.waitFor(() => seen().pid, 15_000);
}
