import type { MxcReleasePayload, MxcReleasePayloadIdentity } from "./mxc-release-payload.mjs";

export interface MxcReleaseGateRecordBuild {
  readonly appVersion: string;
  readonly arch: string;
  readonly launcherSha256: string;
  /** The full manifest, compared when the caller measured it. */
  readonly payload?: MxcReleasePayload;
  readonly payloadIdentity: MxcReleasePayloadIdentity;
}
export interface MxcReleaseGateRecordEvidence {
  readonly ownProxySucceeded: boolean;
  readonly otherListenerRefused: boolean;
  readonly directEgressRefused: boolean;
  readonly forgedLabelsAttributed: boolean;
  readonly noWorkerPort: boolean;
  readonly reparseSubstitutionRefused: boolean;
}
export type MxcReleaseGateRecordParse =
  | { readonly ok: true; readonly evidence: MxcReleaseGateRecordEvidence }
  | { readonly ok: false; readonly reason: "malformed" | "wrong-schema" | "wrong-arch" | "build-mismatch" };

export declare const MXC_RELEASE_GATE_RECORD_SCHEMA: 3;
export declare const MXC_RELEASE_GATE_RECORD_MAX_BYTES: number;
export declare function parseMxcReleaseGateRecord(text: string, build: MxcReleaseGateRecordBuild): MxcReleaseGateRecordParse;
