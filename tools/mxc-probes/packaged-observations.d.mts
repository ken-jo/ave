export declare const HOLDER_BOUNDARY_ROWS: Readonly<{
  ownProxySucceeded: "holder-boundary-own-proxy";
  otherListenerRefused: "holder-boundary-other-listener-refused";
  directEgressRefused: "holder-boundary-direct-egress-refused";
  forgedLabelsAttributed: "holder-boundary-forged-labels-attributed";
  noWorkerPort: "holder-boundary-no-worker-port";
  reparseSubstitutionRefused: "holder-boundary-reparse-substitution-refused";
}>;
export declare const HOLDER_BOUNDARY_FIELDS: readonly (keyof typeof HOLDER_BOUNDARY_ROWS)[];
export declare const HOLDER_BOUNDARY_PROBE: "packaged-extension-process";
export declare const PACKAGED_OBSERVATIONS: readonly string[];
