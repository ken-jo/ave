/** The packaged probe observation that measures each field. */
export const MXC_RELEASE_GATE_ROWS = Object.freeze({
  ownProxySucceeded: "release-gate-own-proxy",
  otherListenerRefused: "release-gate-other-listener-refused",
  directEgressRefused: "release-gate-direct-egress-refused",
  forgedLabelsAttributed: "release-gate-forged-labels-attributed",
  noWorkerPort: "release-gate-no-worker-port",
  // Row 13 requires the post-spawn mapped-image observations for both executable cases.
  reparseSubstitutionRefused: "release-gate-reparse-substitution-refused",
});
export const MXC_RELEASE_GATE_PROBE = "packaged-extension-process";
export const MXC_RELEASE_GATE_FIELDS = Object.freeze(Object.keys(MXC_RELEASE_GATE_ROWS));

export const PACKAGED_OBSERVATIONS = Object.freeze([
  "packaged-stdio-bytes-eof", "packaged-plugin-streams", "packaged-plugin-overflow-streams",
  "dispose", "main-death", "supervisor-death", "cancel-during-native-spawn",
  "wrapped-lifetime-completion", "wrapped-lifetime-cancel",
  ...MXC_RELEASE_GATE_FIELDS.map((field) => MXC_RELEASE_GATE_ROWS[field]),
  "planted-dll-before-load",
]);
