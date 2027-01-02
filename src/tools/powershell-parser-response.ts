import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { SandboxProcessHome } from "../permissions/sandbox-process-home.js";
import { PARSER_TEXT_FILE } from "./powershell-ast.js";

export const MAX_POWERSHELL_PARSER_RESPONSE_BYTES = 1024 * 1024;

export interface PowerShellParserResponse {
  collect(chunk: Buffer): void;
  read(): string;
  /** The HOME its container gets, when the caller made it to start the parser in it. */
  readonly home?: SandboxProcessHome;
  /** Whether its container works in its own HOME, whatever folder the command was admitted for. */
  readonly inHome?: boolean;
  /** Told the parser's own HOME before its container starts. */
  homeReady?(home: string): void;
}

/** Puts the command text in a contained parser's own HOME. */
export function writePowerShellParserText(home: string, command: string): void {
  try {
    writeFileSync(join(home, PARSER_TEXT_FILE), command, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw new Error("the command text could not be handed to its parser", { cause });
  }
}

/** A parser prints one line of JSON, in which every line break is escaped. So its line end is the end mark: nothing before it is an answer. */
const END_MARK = 0x0a;

function completeAnswer(text: string): object | undefined {
  try {
    const answer: unknown = JSON.parse(text);
    return typeof answer === "object" && answer !== null ? answer : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A parser protocol response has its own byte bound, independent of display.
 * `onAnswer` is told a complete answer once, while the parser may still be ending.
 */
export function createPowerShellParserResponse(onAnswer?: (answer: object) => void): PowerShellParserResponse {
  const chunks: Buffer[] = [];
  let size = 0;
  let exceeded = false;
  let answered = false;
  return {
    collect(chunk): void {
      if (exceeded) return;
      if (size + chunk.length > MAX_POWERSHELL_PARSER_RESPONSE_BYTES) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(Buffer.from(chunk));
      size += chunk.length;
      if (onAnswer === undefined || answered || chunk.at(-1) !== END_MARK) return;
      const answer = completeAnswer(Buffer.concat(chunks, size).toString("utf8"));
      if (answer === undefined) return;
      answered = true;
      onAnswer(answer);
    },
    read(): string {
      if (exceeded) throw new Error("PowerShell parser response exceeds the internal byte limit");
      return Buffer.concat(chunks, size).toString("utf8");
    },
  };
}

/** How long what was prepared on a parser's answer may wait for that parser's end before it is too old to be used. */
const PARSER_END_WAIT_MS = 2_000;

/** A launch was prepared on a parser's answer, and that parser did not end cleanly or in time, or the rules changed meanwhile. Nothing was started. */
export class EarlyPreparationUnusableError extends Error {
  constructor() {
    super("What was prepared on the parser's answer cannot be used");
    this.name = "EarlyPreparationUnusableError";
  }
}

/** Resolves when `clean` says so within the wait, and rejects with EarlyPreparationUnusableError otherwise. Every caller gets the same outcome. */
export function parserCleanEnd(clean: Promise<boolean>): () => Promise<void> {
  const proof = new Promise<void>((resolve, reject) => {
    const unproven = (): void => { reject(new EarlyPreparationUnusableError()); };
    const timer = setTimeout(unproven, PARSER_END_WAIT_MS);
    void clean.then((isClean) => { if (isClean) resolve(); else unproven(); }, unproven).finally(() => { clearTimeout(timer); });
  });
  // The launch may still be preparing when this is decided.
  proof.catch(() => undefined);
  return () => proof;
}
