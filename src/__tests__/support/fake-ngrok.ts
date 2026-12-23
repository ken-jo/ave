import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { findHostProgram } from "../../shared/host-program-path.js";

export const FAKE_PUBLIC_URL = "https://made-up.example";

interface FakeNgrokOptions {
  readonly addressFrom?: "api" | "log" | "nowhere";
  /** The number of the documented ngrok error it ends with. */
  readonly failure?: string;
  readonly exitAfterMs?: number;
  readonly startTimeoutMs?: number;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => { probe.listen(0, "127.0.0.1", done); });
  const { port } = probe.address() as AddressInfo;
  await new Promise((done) => probe.close(done));
  return port;
}

/** What to hand to the tunnel module in place of the user's ngrok, and what that stand-in saw. */
export async function fakeNgrok({ startTimeoutMs = 15_000, addressFrom = "api", ...behaviour }: FakeNgrokOptions = {}) {
  const node = findHostProgram("node");
  if (node === null) throw new Error("The stand-in ngrok needs node on PATH");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const directory = mkdtempSync(join(tmpdir(), "fake-ngrok-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const reportPath = join(directory, "report.json");
  const optionsPath = join(directory, "options.json");
  const apiPort = await freePort();
  writeFileSync(optionsPath, JSON.stringify({ ...behaviour, addressFrom, apiPort, reportPath, publicUrl: FAKE_PUBLIC_URL }));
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

export function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
