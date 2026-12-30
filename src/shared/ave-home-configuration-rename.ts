import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { withWindowsPathKindHelperAsync } from "../main/windows-paths/path-kind-launcher.js";
import { AVE_HOME_CONFIGURATION_DIRECTORY } from "./ave-home-configuration-marker.js";

/** Only settings, policy and the root permissions store can use the native commit.
 * The request carries observations, never authority to skip the native owner's checks. */
export interface WindowsConfigurationRename {
  readonly home: string;
  readonly homeIdentity: string;
  readonly configIdentity?: string;
  /** null is creation with ReplaceIfExists=false, never a wildcard. */
  readonly targetIdentity: string | null;
  readonly committedMarkerIdentity?: string;
  readonly rootClock?: string;
  readonly directoryClock?: string;
  readonly sid: string;
  readonly stagePath: string;
  readonly target: string;
  readonly expected: { readonly dev: bigint; readonly ino: bigint; readonly birthtimeNs: bigint };
  readonly content: string;
  readonly claim: Int32Array;
  readonly deadline: number;
}

function refused(): never { throw new Error("Windows configuration rename is not current"); }

function replacementFrame(input: WindowsConfigurationRename): Buffer {
  const { home, target, stagePath, expected, content } = input;
  const name = win32.basename(target);
  const permissions = name === "permissions.json";
  const directory = permissions ? home : win32.join(home, AVE_HOME_CONFIGURATION_DIRECTORY);
  if (permissions ? input.committedMarkerIdentity || input.configIdentity || input.rootClock || input.directoryClock
    : !input.rootClock || !input.configIdentity || !input.directoryClock) refused();
  const stage = win32.basename(stagePath);
  if ((!permissions && name !== "settings.json" && name !== "policy.json") || target !== win32.join(directory, name)
    || stagePath !== win32.join(directory, stage) || !stage.startsWith(`.${name}.`)
    || !/^\.\w+\.json\.\d+\.[0-9a-f-]{36}\.tmp$/u.test(stage)
    || !expected || input.targetIdentity === "" || input.committedMarkerIdentity === "") refused();
  const fields = [Buffer.from(home, "utf16le").toString("hex"), input.sid,
    permissions ? input.homeIdentity : `${input.homeIdentity}:${input.rootClock}`,
    permissions ? "" : `${input.configIdentity}:${input.directoryClock}`,
    input.committedMarkerIdentity ?? "", name, input.targetIdentity ?? "", stage,
    [expected.dev, expected.ino, expected.birthtimeNs].join(":"), String(Buffer.byteLength(content)),
    createHash("sha256").update(content).digest("base64")];
  if (fields.some(field => /[^\x20-\x7e]/u.test(field))) refused();
  const message = fields.join("\n");
  const frame = Buffer.alloc(4 + message.length);
  frame.writeUInt32LE(message.length);
  frame.write(message, 4, "ascii");
  return frame;
}

// Only an empty private pipe is reused across a burst of permission edits.
// Each request takes a fresh executable lock, token, DACL and file handles.
const PERMISSIONS_IDLE_MS = 1_000;

class ReplacementPipe {
  readonly child;
  readonly closed: Promise<void>;
  receive?: (bytes: Buffer) => void;
  failed?: (error: unknown) => void;

  constructor(helper: string, readonly key: string | undefined) {
    const child = spawn(helper, ["--commit-home-config-v1", "--replace-v1"], { windowsHide: true });
    this.child = child;
    this.closed = new Promise(resolve => child.once("close", () => resolve()));
    const stop = (cause: unknown) => {
      this.failed?.(cause);
      if (!child.killed) child.kill();
    };
    child.once("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.stderr.on("data", () => stop(new Error("Configuration helper failed")));
    child.stdout.on("data", (bytes: Buffer) => {
      if (this.receive) this.receive(bytes);
      else stop(new Error("Unsolicited configuration response"));
    });
    child.once("close", () => {
      if (idle?.pipe === this) clearIdle();
      this.failed?.(new Error("Configuration helper did not confirm replacement"));
    });
  }

  close() {
    this.child.stdin.end();
    const force = setTimeout(() => this.child.kill(), PERMISSIONS_IDLE_MS);
    return this.closed.finally(() => clearTimeout(force));
  }
}

let retirement = 0;
let idle: { pipe: ReplacementPipe; timer: ReturnType<typeof setTimeout> } | undefined;

function clearIdle() {
  const previous = idle;
  if (previous) clearTimeout(previous.timer);
  idle = undefined;
  return previous?.pipe;
}

export function retireWindowsConfigurationPipe(): Promise<void> | undefined {
  retirement++;
  return clearIdle()?.close();
}

async function exchange(pipe: ReplacementPipe, input: WindowsConfigurationRename, frame: Buffer,
  assertCurrent: () => void, signal: AbortSignal, generation: number): Promise<void> {
  const { claim, deadline } = input;
  const { child } = pipe;
  let granted = false;
  const timeout = setTimeout(() => child.kill(), Math.max(1, Math.ceil(deadline - performance.now())));
  const abort = () => { if (!granted) pipe.failed?.(signal.reason); };
  try {
    const result = await new Promise<string>((resolve, reject) => {
      pipe.failed = reject;
      pipe.receive = bytes => {
        try {
          if (bytes.length !== 1) refused();
          const value = bytes.toString("latin1");
          if (granted) {
            if (!/^[CBAFX]$/u.test(value)) refused();
            resolve(value);
            return;
          }
          if (value !== "R") refused();
          assertCurrent();
          signal.throwIfAborted();
          if (!(performance.now() < deadline) || Atomics.compareExchange(claim, 0, 0, 1) !== 0) refused();
          granted = true;
          child.stdin.write("G");
        } catch (error) { reject(error); }
      };
      signal.addEventListener("abort", abort, { once: true });
      child.stdin.write(frame);
    });
    if (result !== "C") {
      Atomics.store(claim, 0, 4);
      throw Object.assign(new Error("Windows configuration replacement failed"), {
        code: result === "B" ? "EBUSY" : result === "A" ? "EACCES" : "EIO",
      });
    }
    Atomics.store(claim, 0, 3);
    if (generation === retirement && pipe.key && !signal.aborted && !idle && child.exitCode === null && !child.killed) {
      idle = { pipe, timer: setTimeout(() => { void clearIdle()?.close(); }, PERMISSIONS_IDLE_MS) };
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    pipe.failed = undefined;
    pipe.receive = undefined;
    if (idle?.pipe !== pipe) await pipe.close();
  }
}

/** The child holds the no-follow chain, marker and exclusive stage. It can only
 * rename the verified handle after the owner grants this one exchange. */
export async function commitConfigurationRename(input: WindowsConfigurationRename, assertCurrent = () => {},
  signal = new AbortController().signal): Promise<void> {
  const { claim, deadline } = input;
  if (Atomics.load(claim, 0) !== 0 || !(performance.now() < deadline)) refused();
  const frame = replacementFrame(input);
  const generation = retirement;
  await withWindowsPathKindHelperAsync(async (helper, identify) => {
    assertCurrent();
    signal.throwIfAborted();
    if (!(performance.now() < deadline) || Atomics.load(claim, 0) !== 0) refused();
    const key = identify && win32.basename(input.target) === "permissions.json"
      ? [helper, identify(), input.home, input.homeIdentity, input.sid].join("\0") : undefined;
    const previous = key && idle?.pipe.key === key ? clearIdle() : undefined;
    const pipe = previous ?? new ReplacementPipe(helper, key);
    await exchange(pipe, input, frame, assertCurrent, signal, generation);
  }, signal);
}
