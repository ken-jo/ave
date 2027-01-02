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

/** A parser protocol response has its own byte bound, independent of display. */
export function createPowerShellParserResponse(): PowerShellParserResponse {
  const chunks: Buffer[] = [];
  let size = 0;
  let exceeded = false;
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
    },
    read(): string {
      if (exceeded) throw new Error("PowerShell parser response exceeds the internal byte limit");
      return Buffer.concat(chunks, size).toString("utf8");
    },
  };
}
