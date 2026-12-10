// Discovery contract shared by the Local API server and the `ave` command, which must not load the server module.
// Feature namespace id — resolves to `~/.ave/local-api/`; the CLI reads the same namespace.
export const LOCAL_API_FEATURE = "local-api";

// The discovery file the CLI reads to find the running server.
export const LOCAL_API_INFO_FILE = "server.json";

// Discovery info persisted after the server is listening. `secret` is a local capability token protected only by the 0o600 file mode (see local-api-server.ts) —
// treat it exactly like an SSH private key.
export interface LocalApiServerInfoFile {
  // The actual bound loopback port (ephemeral; never 0 once listening).
  port: number;
  // Per-boot bearer secret (64 hex chars). NEVER logged.
  secret: string;
  // The main-process pid, so a CLI can detect a stale file after a crash.
  pid: number;
  // Additive A2A discovery, present only when that route family is active.
  a2a?: {
    protocolVersion: string;
    agentCardPaths: string[];
  };
}
