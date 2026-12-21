import { execFile } from "node:child_process";
import { StudioCaptureError } from "../shared/plugin-studio.js";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLineLength } from "../shared/windows-command-line.js";
import { runWindowsNative, windowsHelper } from "../shared/windows-native-host.js";
import { runQuery, withWindowsPathKindHelper } from "./windows-path-kind-launcher.js";

interface WindowsFolderIdentity {
  dev: bigint;
  ino: bigint;
}

interface WindowsFolderStat extends WindowsFolderIdentity {
  kind: "directory" | "file" | "link";
  size: number;
  executable: false;
}

function parseCaptureStat(bytes: Buffer): WindowsFolderStat {
  const match = /^(directory|file|link) (\d+) (\d+) (\d+)\n$/u.exec(bytes.toString("ascii"));
  if (!match) throw new Error("Invalid Windows folder metadata");
  const [, kind, dev = "", ino = "", size = ""] = match;
  return { kind: kind as WindowsFolderStat["kind"], dev: BigInt(dev), ino: BigInt(ino), size: Number(size), executable: false };
}

// A held selection appends its on-disk leaf name as UTF-16LE hex.
function parseHeldStat(bytes: Buffer): { stat: WindowsFolderStat; name: string } {
  const match = /^([a-z]+ \d+ \d+ \d+) ((?:[0-9a-f]{4})+)\n$/u.exec(bytes.toString("ascii"));
  if (!match) throw new Error("Invalid Windows folder metadata");
  const [, head = "", name = ""] = match;
  return { stat: parseCaptureStat(Buffer.from(`${head}\n`, "ascii")), name: Buffer.from(name, "hex").toString("utf16le") };
}

function captureError(code?: string | number | null): Error {
  if (code === 3) return new StudioCaptureError("capture-stale-object", "Windows folder entry no longer matches the pinned object");
  if (code === 6) return new StudioCaptureError("capture-drive-changed", "Windows folder drive mapping changed");
  if (code === 7) return new StudioCaptureError("capture-volume-evidence", "Windows folder volume lacks capture evidence");
  if (code === 8) return new StudioCaptureError("capture-remote-target", "Windows folder target is remote");
  if (code === 5) return Object.assign(new Error("Folder entry does not exist"), { code: "ENOENT" });
  return new Error("Windows folder capture failed");
}

function captureWindowsFolderEntry(mode: "--dir-capture-list" | "--dir-capture-read" | "--dir-capture-stat", path: string, maxBuffer: number, operands: readonly string[]): Promise<Buffer> {
  return runWindowsNative(() => withWindowsPathKindHelper((helper) => new Promise((resolve, reject) => {
    const args = [mode, path, ...operands];
    runQuery(helper, args, {
      windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.windowsAclRequestMs, encoding: "buffer", maxBuffer: Math.max(maxBuffer, 4096),
    }, (error, stdout) => {
      if (error || stdout.length > maxBuffer) {
        reject(captureError(error?.code));
      } else {
        resolve(stdout);
      }
    });
  })));
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function checkCaptureLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_CAPTURE_BYTES) {
    throw new RangeError("Windows folder read exceeds the native byte limit");
  }
}

export function readWindowsFolderFile(path: string, expected: WindowsFolderIdentity, maxBytes: number, bindings: readonly string[] = []): Promise<Buffer> {
  checkCaptureLimit(maxBytes);
  return captureWindowsFolderEntry("--dir-capture-read", path, maxBytes + 1, [String(expected.dev), String(expected.ino), String(maxBytes), ...bindings]);
}

export async function statWindowsFolderEntry(path: string, bindings: readonly string[] = []): Promise<WindowsFolderStat> {
  return parseCaptureStat(await captureWindowsFolderEntry("--dir-capture-stat", path, 256, bindings));
}

export function holdWindowsFolderSelection(path: string, bindings: readonly string[]): Promise<{
  stat: WindowsFolderStat;
  /** On-disk leaf name read from the held handle, not from the entered path. */
  name: string;
  readFile(maxBytes: number): Promise<Buffer>;
  finish(): Promise<void>;
  close(): Promise<void>;
}> {
  type Selection = Awaited<ReturnType<typeof holdWindowsFolderSelection>>;
  const launch = (helper: string, retryMs?: number) => new Promise<Selection>((resolve, reject) => {
    let exited: (error: Error | null) => void = () => {};
    const done = new Promise<Error | null>(resolve => { exited = resolve; });
    const complete = (error: { code?: string | number } | null) => {
      clearTimeout(timer);
      const failure = error ? captureError(error.code) : null;
      exited(failure);
      reject(failure ?? captureError());
    };
    const args = ["--dir-capture-hold", path, ...bindings];
    const held = retryMs === undefined && windowsHelper && windowsCommandLineLength(helper, args) <= WINDOWS_COMMAND_LINE_LIMIT ? windowsHelper.stream(args) : undefined;
    const read = held && windowsHelper?.read(TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    let exposed = false;
    const child = held ?? execFile(helper, args, {
      windowsHide: true, encoding: "buffer", maxBuffer: MAX_CAPTURE_BYTES + 4096,
    }, complete);
    held?.once("close", (status: number | null) => {
      // A selection already handed to the caller cannot be rebound to a different handle.
      if (status === null && read && !exposed) {
        clearTimeout(timer);
        try {
          resolve(withWindowsPathKindHelper(path => launch(path, read.remaining())));
        } catch (error) {
          reject(error);
        }
      } else complete(status === 0 ? null : { code: status ?? undefined });
    });
    const startTimer = () => setTimeout(() => { child.kill(); }, TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    const end = async () => {
      clearTimeout(timer);
      timer = startTimer();
      child.stdin?.end(Buffer.from([1]));
      const failure = await done;
      if (failure) throw failure;
    };
    let timer = setTimeout(() => { child.kill(); }, retryMs ?? read?.attemptMs ?? TOOL_TIMEOUT_POLICY.windowsAclRequestMs);
    let readStarted = false;
    child.stdin?.on("error", () => {}); // An exited helper reports the error via done.
    let reply = Buffer.alloc(0);
    const onMetadata = (chunk: Buffer) => {
      reply = Buffer.concat([reply, chunk]);
      if (!reply.includes(10)) return;
      child.stdout?.off("data", onMetadata);
      clearTimeout(timer);
      try {
        exposed = true;
        const { stat, name } = parseHeldStat(reply);
        resolve({
          stat,
          name,
          async readFile(maxBytes) {
            checkCaptureLimit(maxBytes);
            if (stat.kind !== "file" || readStarted) throw captureError();
            readStarted = true;
            const bytes = new Promise<Buffer>((resolveBytes, rejectBytes) => {
              const chunks: Buffer[] = [];
              let received = 0;
              let length: number | undefined;
              const onBytes = (chunk: Buffer) => {
                chunks.push(chunk);
                received += chunk.length;
                if (length === undefined && received >= 4) length = Buffer.concat(chunks).readUInt32LE();
                if ((length !== undefined && length > maxBytes + 1) || received > maxBytes + 5) {
                  child.stdout?.off("data", onBytes);
                  child.kill();
                  rejectBytes(captureError());
                } else if (length !== undefined && received === length + 4) {
                  child.stdout?.off("data", onBytes);
                  resolveBytes(Buffer.concat(chunks, received).subarray(4));
                }
              };
              child.stdout?.on("data", onBytes);
              void done.then(failure => rejectBytes(failure ?? captureError()));
              const command = Buffer.alloc(5);
              command[0] = 2;
              command.writeUInt32LE(maxBytes, 1);
              timer = startTimer();
              child.stdin?.write(command);
            });
            try {
              return await bytes;
            } finally {
              clearTimeout(timer);
            }
          },
          finish: end,
          async close() {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await done;
          },
        });
      } catch (error) {
        child.kill();
        reject(error);
      }
    };
    child.stdout?.on("data", onMetadata);
  });
  return runWindowsNative(() => withWindowsPathKindHelper(helper => launch(helper)));
}

export async function listWindowsFolder(path: string, expected: WindowsFolderIdentity, bindings: readonly string[] = []): Promise<string[]> {
  const bytes = await captureWindowsFolderEntry("--dir-capture-list", path, 8 * 1024 * 1024, [String(expected.dev), String(expected.ino), ...bindings]);
  if (bytes.length === 0) return [];
  const names = bytes.toString("utf16le").split("\0");
  if (bytes.length % 2 !== 0 || names.pop() !== "" || names.some((name) => !name || /[\\/]/u.test(name) || name === "." || name === "..")) {
    throw new Error("Invalid Windows directory listing");
  }
  return names;
}
