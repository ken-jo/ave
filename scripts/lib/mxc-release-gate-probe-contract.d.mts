export declare const MXC_RELEASE_GATE_ROWS: Readonly<{
  ownProxySucceeded: "release-gate-own-proxy";
  otherListenerRefused: "release-gate-other-listener-refused";
  directEgressRefused: "release-gate-direct-egress-refused";
  forgedLabelsAttributed: "release-gate-forged-labels-attributed";
  noWorkerPort: "release-gate-no-worker-port";
  reparseSubstitutionRefused: "release-gate-reparse-substitution-refused";
}>;
export declare const MXC_RELEASE_GATE_FIELDS: readonly (keyof typeof MXC_RELEASE_GATE_ROWS)[];
export declare const MXC_RELEASE_GATE_PROBE: "packaged-extension-process";
export declare const PACKAGED_OBSERVATIONS: readonly string[];
