import { randomUUID } from "node:crypto";
import type { ObservedCommandOutcome } from "./agent-terminal-observation.js";

const executableRefusals = new WeakSet<object>();

export function markShellExecutableRefusal<T extends object>(result: T): T {
  executableRefusals.add(result);
  return result;
}

export function isShellExecutableRefusal(result: object): boolean {
  return executableRefusals.has(result);
}

export const SHELL_EXECUTABLE_REFUSAL_MESSAGE = "The approved executable changed. Request approval again.";

export function createShellExecutableGuard(program: string, path: string, pin: string) {
  const token = `ave-executable-${randomUUID()}:`;
  const prefix = Buffer.from(token);
  let pending = Buffer.alloc(0);
  let settled = false;
  let refused = false;
  return {
    // Both outcomes write to the same stream before the command can produce output.
    script: `if [[ $(builtin type -t -- ${program}) == file && $(builtin type -P -- ${program}) -ef ${path} ]]${pin}; then builtin printf '%s' '${token}1' >&2 || exit 126; else builtin printf '%s' '${token}0' >&2; exit 126; fi; `,
    stderr(chunk: Buffer): Buffer {
      if (settled) return chunk;
      const input = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      const marker = input.indexOf(prefix);
      if (marker !== -1 && marker + prefix.length < input.length) {
        settled = true;
        pending = Buffer.alloc(0);
        const status = input[marker + prefix.length];
        refused = status === 0x30;
        return refused || status === 0x31
          ? Buffer.concat([input.subarray(0, marker), input.subarray(marker + prefix.length + 1)]) : input;
      }
      for (let size = Math.min(prefix.length, input.length); size > 0; size--) {
        if (input.subarray(input.length - size).equals(prefix.subarray(0, size))) {
          pending = Buffer.from(input.subarray(input.length - size));
          return input.subarray(0, input.length - size);
        }
      }
      pending = Buffer.alloc(0);
      return input;
    },
    flush(): Buffer {
      const remaining = pending;
      pending = Buffer.alloc(0);
      settled = true;
      return remaining;
    },
    refusalOutcome(code: number | null): Extract<ObservedCommandOutcome, { kind: "not-run" }> | undefined {
      return refused && code === 126 ? { kind: "not-run", reason: "denied" } : undefined;
    },
  };
}
