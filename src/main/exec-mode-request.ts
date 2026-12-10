// Dependency-free so the logger, and every entry that loads it, can read raw argv at import time.
// The logger reads raw argv at import time; even malformed headless requests must send diagnostics to stderr.
export function execModeRequested(argv: readonly string[]): boolean {
  return argv.some(
    (arg) =>
      arg === "--exec"
      || arg.startsWith("--exec=")
      || arg === "--exec-operator-attestation"
      || arg.startsWith("--exec-operator-attestation=")
      || arg === "--exec-workload-broker"
      || arg.startsWith("--exec-workload-broker=")
      || arg === "--exec-workload-capability"
      || arg.startsWith("--exec-workload-capability=")
      || arg === "--set-secret"
      || arg.startsWith("--set-secret="),
  );
}
