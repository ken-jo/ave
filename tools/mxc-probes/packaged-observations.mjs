/** The packaged probe observation that measures each field. */
export const HOLDER_BOUNDARY_ROWS = Object.freeze({
  ownProxySucceeded: "holder-boundary-own-proxy",
  otherListenerRefused: "holder-boundary-other-listener-refused",
  directEgressRefused: "holder-boundary-direct-egress-refused",
  forgedLabelsAttributed: "holder-boundary-forged-labels-attributed",
  noWorkerPort: "holder-boundary-no-worker-port",
  // Row 13 requires the post-spawn mapped-image observations for both executable cases.
  reparseSubstitutionRefused: "holder-boundary-reparse-substitution-refused",
});
export const HOLDER_BOUNDARY_PROBE = "packaged-extension-process";
export const HOLDER_BOUNDARY_FIELDS = Object.freeze(Object.keys(HOLDER_BOUNDARY_ROWS));

export const PACKAGED_OBSERVATIONS = Object.freeze([
  "packaged-stdio-bytes-eof", "packaged-plugin-streams", "packaged-plugin-overflow-streams",
  "dispose", "main-death", "supervisor-death", "cancel-during-native-spawn",
  "wrapped-lifetime-completion", "wrapped-lifetime-cancel",
  ...HOLDER_BOUNDARY_FIELDS.map((field) => HOLDER_BOUNDARY_ROWS[field]),
  "planted-dll-before-load",
]);
