import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("container route call sites", () => {
  const sources = execFileSync("git", ["ls-files", "-z", "src", "tools", "scripts"], { encoding: "utf8" }).split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/u.test(file)
      && !/\/(?:__tests__|__probes__)\//u.test(file) && !/\.test\.[cm]?[jt]sx?$/u.test(file))
    .map((file) => ({ file, source: readFileSync(file, "utf8") }));

  function callers(pattern: RegExp, definition: string): string[] {
    return sources.filter(({ file, source }) => file !== definition && pattern.test(source)).map(({ file }) => file);
  }

  it("permits only the boot producer to publish the Windows substrate", () => {
    expect(callers(/\bsetWindowsSandboxSubstrate\s*\(/u, "src/permissions/sandbox-capability.ts"))
      .toEqual(["src/boot/steps/sandbox-init.ts"]);
  });

  it("starts the document engine as an installed app, through no sandbox or holder (owner decision 2026-11-28)", () => {
    const engine = readFileSync(resolve("src/observation/libreoffice-process.ts"), "utf8");
    expect(engine).not.toMatch(/from "\.\.\/(permissions|sandbox)\//u);
    // The gate only ends the app together with Ave: it hands the command and its arguments on as they are.
    expect(engine).toMatch(/\bspawnGatedManagedProcess\(command, args, /u);
  });

  it("shares the request builder between boot verification and the POSIX shell launch", () => {
    // The macOS shell and holder share the Seatbelt admission step before ranking through the POSIX function.
    expect(callers(/\brankSeatbeltPolicy\s*\(/u, "src/permissions/seatbelt-profile.ts"))
      .toEqual(["src/permissions/mxc-macos.ts", "src/permissions/seatbelt-holder-launch.ts"]);
    expect(callers(/\brankPosixContainerRows\s*\(/u, "src/permissions/mxc-posix.ts"))
      .toEqual(["src/permissions/holder-admission-linux.ts", "src/permissions/mxc-linux.ts",
        "src/permissions/seatbelt-profile.ts", "src/tools/mxc-posix-shell-launch.ts"]);
    // The setup benchmark uses the shared builder to generate the profile it runs against its fixture.
    expect(callers(/\bmxc-macos\.[jt]s\b|\bdetectHostMxcMacShellSupport\b/u, "src/permissions/mxc-macos.ts"))
      .toEqual(["scripts/perf/bench-core-a2.ts", "scripts/perf/bench-core-a4.ts", "src/boot/steps/sandbox-init.ts",
        "src/permissions/mxc-macos-request.ts", "src/tools/mxc-posix-shell-launch.ts"]);
    expect(callers(/\bsetContainerShellSubstrate\s*\(/u, "src/permissions/sandbox-capability.ts"))
      .toEqual(["src/boot/steps/sandbox-init.ts"]);
  });

  it("keeps workload signalling out of the macOS shell routes", () => {
    const files = [
      "src/tools/mxc-posix-shell-launch.ts",
      "src/permissions/mxc-macos.ts",
      "src/permissions/mxc-shell-supervisor-client.ts",
      "src/permissions/mxc-shell-supervisor.ts",
      "src/permissions/mxc-shell-supervisor-service.ts",
    ];
    const route = files.map(file => readFileSync(file, "utf8")).join("\n");
    expect(route).not.toMatch(/(?:\bexecFile\b|\bps\b|\bpgrep\b|mxc-exec-mac|\bprocess\.kill\b|\bdetached\s*:)/u);
    expect(route.match(/\b\w+\.kill\s*\([^)]*\)|\b(?:killChild|signalProcess\w*)\s*\([^)]*\)/gu)).toEqual(['killChild(child, "SIGKILL")']);
    expect(route).toMatch(/if \(result\.cleanupUnverified[^\n]*\) \{\s*killChild\(child, "SIGKILL"\);/u);
  });

  it("limits the route selector to startup, holder selection and filter proof", () => {
    const definition = "src/shared/container-platform.ts";
    expect(callers(/\bisContainerRouteEnabled\b/u, definition)).toEqual([]);
    expect(callers(/\bisContainerShellRouteEnabled\s*\(/u, definition)).toEqual([
      "src/boot/steps/sandbox-init.ts", "src/permissions/os-sandbox.ts", "src/permissions/sandbox-capability.ts",
    ]);
    expect(callers(/\bisContainerHolderRouteEnabled\s*\(/u, definition))
      // Boot runs the macOS holder route check only once the holder route is on.
      // Row 2 admits a macOS user hook on the proven holder route; the hook plan puts it there only on that route.
      // A `process` plugin launch is refused wherever the holder route runs plugins (owner card 2026-11-28).
      // The shared Linux launch-readiness gate decides whether the online holder route applies before any holder launch.
      // The web code-mode bench only reads it to skip its macOS holder measurement when the route is off.
      .toEqual(["scripts/perf/bench-webuse-code-mode.ts", "src/boot/steps/sandbox-init.ts", "src/permissions/confined-child.ts",
        "src/permissions/mxc-linux-launch-readiness.ts", "src/permissions/os-sandbox.ts", "src/permissions/sandbox-capability.ts", "src/plugins/isolation/out-of-process-plugin.ts", "src/sandbox/wrap-bundled-command.ts"]);
  });
});
