import { runDocumentEngineSystemCommand } from "./document-engine-system-command.js";

export interface DocumentEngineSignatureTiming {
  publisherMs?: number;
  assessmentMs?: number;
  sealMs?: number;
}

function invalidSignature(): never { throw new Error("Document engine signature is invalid"); }

export type DocumentEngineSignaturePurpose = "admission" | "readiness" | "launch";

/** Check the publisher and bundle seal, and assess execution policy when admitting the app or publishing readiness. */
export async function verifyDocumentEngineAppSignature(path: string, signal: AbortSignal,
  purpose: DocumentEngineSignaturePurpose, timing?: DocumentEngineSignatureTiming): Promise<void> {
  let started = performance.now();
  try {
    const identity = await runDocumentEngineSystemCommand("/usr/bin/codesign", ["--display", "--verbose=4", path], signal);
    if (!/^TeamIdentifier=7P5S3ZLCN7$/m.test(identity) || !/^Identifier=org\.libreoffice\.script$/m.test(identity)
      || !/^Authority=Developer ID Application: The Document Foundation \(7P5S3ZLCN7\)$/m.test(identity)) return invalidSignature();
  } finally {
    if (timing) timing.publisherMs = performance.now() - started;
  }
  if (purpose !== "launch") {
    started = performance.now();
    try {
      await runDocumentEngineSystemCommand("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", path], signal);
    } finally {
      if (timing) timing.assessmentMs = performance.now() - started;
    }
  }
  started = performance.now();
  try {
    await runDocumentEngineSystemCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", path], signal);
  } finally {
    if (timing) timing.sealMs = performance.now() - started;
  }
}
