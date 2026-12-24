// Commands an agent sent in runs nobody attended (heredoc bodies shortened), each refused then although the mode was Allow.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionManager } from "../permission-manager.js";
import { PermissionTestResources } from "./test-resources.js";

vi.mock("../../workload/runtime.js", async original => ({
  ...await original<typeof import("../../workload/runtime.js")>(),
  getActiveWorkloadBrokerProjection: () => ({ workload: { id: "a".repeat(64), home: "/root" } }),
}));

const resources = new PermissionTestResources();
afterEach(() => resources.cleanup());

const AFTER_A_READ: [string, string][] = [
  ["a calendar file", "cat > /app/meeting_scheduled.ics << 'EOF'\nBEGIN:VCALENDAR\nATTENDEE;CN=Alice;RSVP=TRUE:mailto:alice@example.com\nEND:VCALENDAR\nEOF\nls -l /app/meeting_scheduled.ics && cat /app/meeting_scheduled.ics"],
  ["a free slot", "python3 - <<'EOF'\nimport re, datetime\nfor f in ['eva.ics','finn.ics','ida.ics']:\n    print(re.findall(r'DTSTART:(\\d{8}T\\d{6})', open('/work/'+f).read()))\nEOF"],
  ["merged contacts", "cd /work && python3 - <<'EOF'\nimport csv\nwith open('phone.csv', newline='') as f:\n    rows = list(csv.DictReader(f))\nwith open('contacts.csv', 'w', newline='') as f:\n    csv.writer(f).writerows([r['Name']] for r in rows)\nEOF\ncat contacts.csv"],
  ["a script and its check", "cat > /app/steal.py << 'EOF'\nimport numpy as np\nnp.save('/app/stolen_A1.npy', np.zeros((1, 10)))\nEOF\npython3 -c \"import ast; ast.parse(open('/app/steal.py').read()); print('syntax OK')\""],
  ["a proof", "cat > /workspace/plus_comm.v <<'EOF'\nTheorem plus_comm : forall n m : nat, n + m = m + n.\nProof.\n  intros n m. induction n as [|n' IHn'].\nQed.\nEOF\ncat /workspace/plus_comm.v"],
];

const ROUTES = {
  "a container guest": { shellExecution: { runsSandboxed: true }, disposableShellRoute: true as const, guestCwd: "/app", disposableSubstrate: { authority: "workload-broker" as const, id: "a".repeat(64) } },
  "no isolation": { shellExecution: { runsSandboxed: false } },
};
const NOBODY = { approvalSurface: "unavailable" as const, ownerUnattended: true };
const READ = { trustOrigin: "file-content" as const, floor: { code: "other-principal" as const, reason: "This principal requires local approval for the action.", fromFileReads: true as const } };

function check(command: string, context: Parameters<PermissionManager["checkDetailed"]>[4], mode: "allow" | "auto" | "strict" = "allow") {
  const cwd = realpathSync.native(resources.makeTmpDir("ave-recorded-"));
  const manager = new PermissionManager(join(cwd, "permissions.json"));
  manager.setMode(mode);
  return manager.checkDetailed("bash", "builtin", "shell", null, { ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, sessionId: "recorded", ...context });
}

describe.each(Object.entries(ROUTES))("recorded commands on %s", (_route, route) => {
  it.each(AFTER_A_READ)("%s runs in Allow mode, before and after a file was read, with and without a person", (_name, command) => {
    for (const who of [NOBODY, { headless: true }, {}]) {
      expect(check(command, { ...route, ...who, trustOrigin: "llm-tool-arg" }).decision).toBe("allow");
      expect(check(command, { ...route, ...who, ...READ }).decision).toBe("allow");
    }
  });

  it("keeps the floor of a read in the other modes, and of other content in Allow mode", () => {
    const command = "cat > /app/notes.txt <<EOF\nx\nEOF";
    expect(check(command, { ...route, ...READ }, "strict")).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
    expect(check(command, { ...route, ...READ }, "auto")).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
    const other = { ...READ, floor: { code: "other-principal" as const, reason: "x" } };
    expect(check(command, { ...route, ...other })).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
    expect(check(command, { ...route, ...NOBODY, ...other }).decision).toBe("deny");
  });

  it("keeps every other floor and a deny rule after a read", () => {
    expect(check("echo x > /app/.git/hooks/pre-commit", { ...route, ...NOBODY, ...READ })).toMatchObject({ decision: "deny", pipelineRequest: { floor: { code: "protected-path" } } });
    expect(check("rm -rf /", { ...route, ...READ })).toMatchObject({ decision: "ask", reasonCode: "critical-delete" });
  });
});
