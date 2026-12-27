import { runDocumentEngineSystemCommand } from "./document-engine-system-command.js";

export interface DocumentEngineSignatureTiming {
  publisherMs?: number;
}

function invalidSignature(): never { throw new Error("Document engine signature is invalid"); }

export type DocumentEngineSignaturePurpose = "admission" | "launch";

/**
 * Read the publisher named in the signature. Admission also assesses execution policy and verifies the seal of the whole bundle, which takes seconds;
 * a start relies on that result while the captured paths are unchanged (owner decision 21, 2026-12-24).
 */
export async function verifyDocumentEngineAppSignature(path: string, signal: AbortSignal,
  purpose: DocumentEngineSignaturePurpose, timing?: DocumentEngineSignatureTiming): Promise<void> {
  const started = performance.now();
  try {
    const identity = await runDocumentEngineSystemCommand("/usr/bin/codesign", ["--display", "--verbose=4", path], signal);
    if (!/^TeamIdentifier=7P5S3ZLCN7$/m.test(identity) || !/^Identifier=org\.libreoffice\.script$/m.test(identity)
      || !/^Authority=Developer ID Application: The Document Foundation \(7P5S3ZLCN7\)$/m.test(identity)) return invalidSignature();
  } finally {
    if (timing) timing.publisherMs = performance.now() - started;
  }
  if (purpose === "launch") return;
  // Both must pass. They run side by side because each reads the whole app; the first refusal ends the other one.
  const refused = new AbortController();
  const checking = AbortSignal.any([signal, refused.signal]);
  let refusal: unknown;
  const check = (command: string, args: readonly string[]): Promise<unknown> =>
    runDocumentEngineSystemCommand(command, args, checking).catch((error: unknown) => {
      refusal ??= error;
      refused.abort(error);
    });
  await Promise.all([
    check("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", path]),
    check("/usr/bin/codesign", ["--verify", "--deep", "--strict", path]),
  ]);
  if (refusal !== undefined) throw refusal;
}
