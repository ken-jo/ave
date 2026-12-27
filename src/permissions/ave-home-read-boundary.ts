// One segment of a re-allowed child: a literal name, or a predicate over one folded name.
type BoundarySegment = string | ((name: string) => boolean);

interface AveHomeReadReallow {
  readonly segments: readonly BoundarySegment[];
  readonly why: string;
  readonly requiresDependency?: true;
  readonly requiresMcpHome?: true;
  /** Open only inside the package folder a Windows package hook or MCP server runs from; closed to every other process. */
  readonly requiresOwnPackage?: true;
  /** The platforms the row applies on; every platform when absent. */
  readonly platforms?: readonly NodeJS.Platform[];
}

// A directory a host composer names per extension or server: never a dot entry (caches, install staging) and never one of the
// host records that share its parent, or their `<name>.*` rotations. Names are case-folded like the path they came from.
const directoryBeside = (...records: readonly string[]) => (name: string): boolean =>
  !name.startsWith(".") && !records.some((record) => name === record || name.startsWith(`${record}.`));
// The contribution-approval store shares the payload cache directory and is not a payload.
const payloadDirectory = directoryBeside("plugin-contribution-trust");
// `McpManager.ensureStdioSandboxRoot` keeps `[A-Za-z0-9._-]` and strips leading dots, so a dotted id such as `build.json` is a server.
const mcpServerDirectory = (name: string): boolean => /^[a-z0-9_-][a-z0-9._-]*$/iu.test(name) && directoryBeside("servers.json")(name);
// `McpInstaller.dataDir`: one `assertSafeArtifactSlug` directory per installed marketplace server.
const artifactSlug = (name: string): boolean => /^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(name);

// `<project>/<run>/<stage>` under `worktrees`: the host's slugs, and a stage id, which never begins with `_`.
const workspaceSlug = (name: string): boolean => /^[a-z0-9][a-z0-9-]*$/u.test(name);
const stageDirectory = (name: string): boolean => /^[a-z0-9][a-z0-9-]{0,31}$/u.test(name);

/**
 * The sandbox read-deny covers the whole Ave home; these are the only children a confined process may be granted beneath it. A
 * grant is honored only inside one of them, and the protected rows inside them (`config`, `certs`, `sessions`, contribution
 * approvals) still need their own pierce. This is a ceiling, not a grant: each wrap re-opens only what it names.
 */
export const AVE_HOME_READ_REALLOWS: readonly AveHomeReadReallow[] = Object.freeze([
  { segments: ["workspace"], why: "default working directory and in-project write scope of shells and the terminal" },
  { segments: ["sandbox"], why: "per-process sandbox HOME and temp roots on macOS/Linux; each keeps its own deny and re-opens only its own directory" },
  { segments: ["plugins", directoryBeside("registry.json", "auth-partitions.json")], why: "a plugin's install root and its data, storage and worker directories" },
  { segments: ["plugins", ".cache", payloadDirectory], why: "a plugin's payload generations, loaded by its own confined processes" },
  { segments: ["agent-plugin-data", directoryBeside()], why: "an agent plugin's data directory for its hooks and bundled servers" },
  { segments: ["packages", "agent-plugin", directoryBeside()], why: "an agent plugin's installed generations" },
  { segments: ["mcp", mcpServerDirectory], why: "an MCP stdio server's installed files and its private sandbox root" },
  { segments: ["mcp-profiles", name => /^[a-f0-9]{32}$/u.test(name), "home"], requiresMcpHome: true,
    why: "the persistent HOME of the admitted MCP holder" },
  { segments: ["mcp-data", artifactSlug], why: "a marketplace MCP server's persistent `$DATA_DIR`, opened to that server alone" },
  { segments: ["runtime", "plugin-deps", artifactSlug, name => /^[a-z][a-z0-9_]{0,31}$/u.test(name),
    name => /^[a-f0-9]{64}$/u.test(name)], requiresDependency: true, why: "one sealed dependency, granted read-only to its owning plugin's worker" },
  { segments: ["runtime", "local-generations", name => /^[a-f0-9]{64}$/u.test(name)], requiresOwnPackage: true,
    why: "a local package's sealed generation, granted read-only to its own hooks and MCP servers" },
  { segments: ["runtime", "uv"], why: "host-managed uv, granted to programs inside it and to declaring plugins" },
  { segments: ["runtime", "python-envs"], why: "host-managed Python environments, granted the same way" },
  { segments: ["runtime", "venv"], why: "the default host-managed venv, granted to a program inside it" },
  { segments: ["runtime", "python"], why: "the base interpreter that venv was created from, granted with it" },
  { segments: ["runtime", "mxc-dev-holder"], why: "a development build's staged Electron image for Windows holders, granted to the holder it runs", platforms: ["win32"] },
  { segments: ["certs"], why: "corporate CA bundle; still floor-protected, opened only by a declared hostDirectory pierce" },
  { segments: ["sessions"], why: "saved sessions; still floor-protected, opened only by the builtin shell's session pierce" },
  { segments: ["worktrees", workspaceSlug, workspaceSlug, stageDirectory], why: "one workflow stage's own workspace; the run root, `_join` and `_out` beside it stay closed" },
]);

/** Whether `segments` (relative to the Ave home, case-folded like the path they came from) lie inside a re-allowed child. */
export function isAveHomeReadReallowed(segments: readonly string[], platform: NodeJS.Platform = process.platform,
  dependency?: import("./sealed-dependency-worker.js").WindowsDependencyWorker, approvedMcpHome = false, ownPackage = false): boolean {
  return AVE_HOME_READ_REALLOWS.some((row) => row.segments.length <= segments.length
    && (!row.requiresOwnPackage || ownPackage)
    && (!row.requiresMcpHome || approvedMcpHome && row.segments.length === segments.length)
    && (!row.requiresDependency || (platform === "win32" && segments.length === row.segments.length
      && dependency?.pin.root.endsWith(`\\${segments.join("\\")}`)))
    && (row.platforms === undefined || row.platforms.includes(platform))
    && row.segments.every((segment, index) => {
      const value = segments[index];
      if (value === undefined) throw new Error("Ave home re-allow match ran past the path segments");
      return typeof segment === "string" ? segment === value : segment(value);
    }));
}
