// The release-gate record format, shared by the boot loader and the post-package check.
import { z } from "zod";
import { sameMxcReleasePayload, sameMxcReleasePayloadIdentity } from "./mxc-release-payload.mjs";

export const MXC_RELEASE_GATE_RECORD_SCHEMA = 4;
export const MXC_RELEASE_GATE_RECORD_MAX_BYTES = 1 << 20;
const SHA256 = /^[a-f0-9]{64}$/u;

const FileIdentity = z.string().regex(/^[a-f0-9]{48}$/u);
const MappedImage = z.strictObject({
  pid: z.number().int().positive(),
  createdAt: z.string().regex(/^[1-9][0-9]*$/u),
  identity: FileIdentity,
  status: z.literal(0),
  creatorBound: z.boolean(),
});
const ObservedSchema = z.strictObject({
  inbound: z.strictObject({ listening: z.boolean(), hostConnected: z.boolean(), accepted: z.number().int().nonnegative() }),
  row13: z.strictObject({
    heldImageIdentity: FileIdentity,
    control: MappedImage,
    boundary: MappedImage,
    cleanupVerified: z.literal(true),
    denyHostSubstitution: z.enum(["refused", "retained", "exposed", "ambiguous"]),
  }).refine(({ heldImageIdentity, control, boundary }) =>
    control.identity === heldImageIdentity && boundary.identity === heldImageIdentity),
});
export function readMxcReleaseGateObserved(value) {
  const parsed = ObservedSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const RecordSchema = z.strictObject({
  schema: z.literal(MXC_RELEASE_GATE_RECORD_SCHEMA),
  platform: z.literal("win32"),
  arch: z.string(),
  appVersion: z.string(),
  launcherSha256: z.string(),
  payload: z.record(z.string().min(1), z.string().regex(SHA256)),
  payloadIdentity: z.strictObject({
    asarHeaderSha256: z.string().regex(SHA256),
    sizes: z.record(z.string().min(1), z.number().int().nonnegative()),
  }),
  observationsSha256: z.string().regex(SHA256),
  receiptSha256: z.string().regex(SHA256).optional(),
  evidence: z.strictObject({
    ownProxySucceeded: z.boolean(),
    otherListenerRefused: z.boolean(),
    directEgressRefused: z.boolean(),
    forgedLabelsAttributed: z.boolean(),
    noWorkerPort: z.boolean(),
    reparseSubstitutionRefused: z.boolean(),
  }),
  observed: ObservedSchema,
});

const sameKeys = (left, right) => {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key));
};

/** Shape only: no build is compared. */
export function readMxcReleaseGateRecordShape(text) {
  let value;
  try { value = JSON.parse(text); } catch { return { ok: false, reason: "malformed" }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "malformed" };
  if (value.schema !== MXC_RELEASE_GATE_RECORD_SCHEMA) return { ok: false, reason: "wrong-schema" };
  const parsed = RecordSchema.safeParse(value);
  if (!parsed.success || !sameKeys(parsed.data.payload, parsed.data.payloadIdentity.sizes)) return { ok: false, reason: "malformed" };
  return { ok: true, record: parsed.data };
}

/** `build.payloadIdentity` is always compared; `build.payload`, the full manifest, only when the caller measured it. */
export function parseMxcReleaseGateRecord(text, build) {
  const shape = readMxcReleaseGateRecordShape(text);
  if (!shape.ok) return shape;
  const { record } = shape;
  if (record.arch !== build.arch) return { ok: false, reason: "wrong-arch" };
  if (record.appVersion !== build.appVersion || record.launcherSha256 !== build.launcherSha256
      || !sameMxcReleasePayloadIdentity(record.payloadIdentity, build.payloadIdentity)
      || (build.payload !== undefined && !sameMxcReleasePayload(record.payload, build.payload))) return { ok: false, reason: "build-mismatch" };
  const bootstrapSha256 = record.payload[`windows-job/${record.arch}/ave-job.exe`];
  return { ok: true, evidence: Object.freeze({ ...record.evidence }),
    ...(bootstrapSha256 === undefined ? {} : { bootstrapSha256 }) };
}
