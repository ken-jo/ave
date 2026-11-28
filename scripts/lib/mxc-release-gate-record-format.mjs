// The release-gate record format, shared by the boot loader and the post-package check.
import { z } from "zod";
import { sameMxcReleasePayload } from "./mxc-release-payload.mjs";

export const MXC_RELEASE_GATE_RECORD_SCHEMA = 2;
export const MXC_RELEASE_GATE_RECORD_MAX_BYTES = 1 << 20;
const SHA256 = /^[a-f0-9]{64}$/u;

const RecordSchema = z.strictObject({
  schema: z.literal(MXC_RELEASE_GATE_RECORD_SCHEMA),
  platform: z.literal("win32"),
  arch: z.string(),
  appVersion: z.string(),
  launcherSha256: z.string(),
  payload: z.record(z.string().min(1), z.string().regex(SHA256)),
  observationsSha256: z.string().regex(SHA256),
  evidence: z.strictObject({
    ownProxySucceeded: z.boolean(),
    otherListenerRefused: z.boolean(),
    directEgressRefused: z.boolean(),
    forgedLabelsAttributed: z.boolean(),
    noWorkerPort: z.boolean(),
    reparseSubstitutionRefused: z.boolean(),
  }),
});

export function parseMxcReleaseGateRecord(text, build) {
  let value;
  try { value = JSON.parse(text); } catch { return { ok: false, reason: "malformed" }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "malformed" };
  if (value.schema !== MXC_RELEASE_GATE_RECORD_SCHEMA) return { ok: false, reason: "wrong-schema" };
  const parsed = RecordSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  const record = parsed.data;
  if (record.arch !== build.arch) return { ok: false, reason: "wrong-arch" };
  if (record.appVersion !== build.appVersion || record.launcherSha256 !== build.launcherSha256
      || !sameMxcReleasePayload(record.payload, build.payload)) return { ok: false, reason: "build-mismatch" };
  return { ok: true, evidence: Object.freeze({ ...record.evidence }) };
}
