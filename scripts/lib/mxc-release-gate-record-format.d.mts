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
  | { readonly ok: true; readonly evidence: MxcReleaseGateRecordEvidence; readonly bootstrapSha256?: string }
  | { readonly ok: false; readonly reason: "malformed" | "wrong-schema" | "wrong-arch" | "build-mismatch" };

export interface MxcReleaseGateRecord {
  readonly schema: typeof MXC_RELEASE_GATE_RECORD_SCHEMA;
  readonly platform: "win32";
  readonly arch: string;
  readonly appVersion: string;
  readonly launcherSha256: string;
  readonly payload: MxcReleasePayload;
  readonly payloadIdentity: MxcReleasePayloadIdentity;
  readonly observationsSha256: string;
  readonly receiptSha256?: string;
  readonly observed: MxcReleaseGateObserved;
  readonly evidence: MxcReleaseGateRecordEvidence;
}
export type MxcReleaseGateRecordShape =
  | { readonly ok: true; readonly record: MxcReleaseGateRecord }
  | { readonly ok: false; readonly reason: "malformed" | "wrong-schema" };

export declare function readMxcReleaseGateRecordShape(text: string): MxcReleaseGateRecordShape;
export declare const MXC_RELEASE_GATE_RECORD_SCHEMA: 4;
export declare const MXC_RELEASE_GATE_RECORD_MAX_BYTES: number;
export declare function parseMxcReleaseGateRecord(text: string, build: MxcReleaseGateRecordBuild): MxcReleaseGateRecordParse;
interface MxcMappedImageObservation {
  readonly pid: number;
  readonly createdAt: string;
  readonly identity: string;
  readonly status: 0;
  readonly creatorBound: boolean;
}

export interface MxcReleaseGateObserved {
  readonly inbound: { readonly listening: boolean; readonly hostConnected: boolean; readonly accepted: number };
  readonly row13: {
    readonly heldImageIdentity: string;
    readonly control: MxcMappedImageObservation;
    readonly boundary: MxcMappedImageObservation;
    readonly cleanupVerified: true;
    readonly denyHostSubstitution: "refused" | "retained" | "exposed" | "ambiguous";
  };
}
export declare function readMxcReleaseGateObserved(value: unknown): MxcReleaseGateObserved | undefined;
