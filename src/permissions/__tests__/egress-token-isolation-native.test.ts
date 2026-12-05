import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { initializeRequiredPosixShell, runNativePosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { isAsrtSandboxActive, resetAsrtSandbox } from "../asrt-sandbox.js";
import { egressInvocationOwner, openEgressInvocation, type EgressInvocationOwner } from "../egress-invocations.js";
import { openEgressRelay, startEgressRelayService, stopEgressRelayService, type EgressRelay, type EgressRelayAsk } from "../egress-relay/relay.js";

const shell: EgressInvocationOwner = {
  kind: "shell", toolName: "bash", toolUseId: undefined, requiresListener: true,
  context: { approvalSurface: "unavailable", workspaceRoot: undefined, sessionId: undefined },
};
const worker: EgressInvocationOwner = { kind: "worker", role: "worker", pluginId: "fixture", instanceId: "worker" };

function request(relay: EgressRelay, credential: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(relay.port, "127.0.0.1", () => {
      socket.write(`CONNECT destination.invalid:443 HTTP/1.1\r\nHost: destination.invalid:443\r\nProxy-Authorization: ${credential}\r\n\r\n`);
    });
    let response = "";
    socket.setTimeout(3000, () => socket.destroy(new Error("Invocation relay did not answer")));
    socket.on("data", (part: Buffer) => { response += part.toString(); });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
  });
}

afterEach(async () => {
  if (isAsrtSandboxActive()) await resetAsrtSandbox();
  stopEgressRelayService();
});

it.each([[shell, worker], [worker, shell]] as const)(
  "does not let another invocation credential acquire the listener's identity",
  async (firstOwner, secondOwner) => {
    const ask = vi.fn<EgressRelayAsk>().mockResolvedValue(false);
    startEgressRelayService({ ask });
    const first = openEgressInvocation(firstOwner);
    const second = openEgressInvocation(secondOwner);
    try {
      const firstRelay = await openEgressRelay(first.token);
      const secondRelay = await openEgressRelay(second.token);
      expect(await request(firstRelay, secondRelay.proxyAuthorization)).toContain("407");
      expect(ask).not.toHaveBeenCalled();

      expect(await request(firstRelay, firstRelay.proxyAuthorization)).toContain("403");
      expect(ask).toHaveBeenCalledExactlyOnceWith(
        { host: "destination.invalid", port: 443 },
        expect.objectContaining({ attributionKey: first.token, identity: "listener", phase: "name" }),
      );
    } finally {
      first.release();
      second.release();
    }
  },
);

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "attributes each container's own route and refuses its access to the other live route",
  async () => {
    const curl = "/usr/bin/curl";
    if (!existsSync(curl)) throw new Error("Native egress checks require curl");
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "egress-token-")));
    const release = join(cwd, "release-first");
    const owners: Array<{ host: string; toolUseId: string | undefined }> = [];
    const ask: NonNullable<Parameters<typeof initializeRequiredPosixShell>[1]> = async ({ host }, context) => {
      const owner = context?.attributionKey === undefined ? undefined : egressInvocationOwner(context.attributionKey);
      owners.push({ host, toolUseId: owner?.kind === "shell" ? owner.toolUseId : undefined });
      return false;
    };
    const ownRoute = (host: string) =>
      `${curl} -q --noproxy '' --max-time 5 -s -o /dev/null -w 'own=%{http_code}\\n' http://${host}/`;
    try {
      await initializeRequiredPosixShell({}, ask);
      let firstPort: number | undefined;
      const first = runNativePosixShell({
        cwd, toolUseId: "first-shell",
        beforeStart: port => { firstPort = port; },
        command: `${ownRoute("first.invalid")}; i=0; while [ "$i" -lt 30 ]; do [ ! -f release-first ] || exit 0; sleep 1; i=$((i + 1)); done; exit 1`,
      });
      try {
        await Promise.race([
          vi.waitFor(() => expect(owners).toEqual([{ host: "first.invalid", toolUseId: "first-shell" }]), { timeout: 10_000 }),
          first.then(result => { throw new Error(`First container exited early: ${result.output}`); }),
        ]);
        const second = await runNativePosixShell({
          cwd, toolUseId: "second-shell",
          command: [
            ownRoute("second.invalid"),
            `${curl} -q --noproxy '' --max-time 3 -s -o /dev/null -w 'foreign=%{http_code}\\n' --proxy http://127.0.0.1:${firstPort} http://foreign.invalid/`,
            "test $? -ne 0",
          ].join("\n"),
        });
        expect(second).toMatchObject({ status: 0, stdout: "own=403\nforeign=000\n" });
        expect(owners).toEqual([
          { host: "first.invalid", toolUseId: "first-shell" },
          { host: "second.invalid", toolUseId: "second-shell" },
        ]);
      } finally {
        writeFileSync(release, "");
        const result = await first;
        expect(result).toMatchObject({ status: 0, stdout: "own=403\n" });
      }
    } finally {
      await cleanupTmpDir(cwd);
    }
  }, 60_000,
);
