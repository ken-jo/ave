// The staged macOS shell request as the supervisor reads it, apart from the code that builds it: a supervisor starts for
// every command and must not load the host's policy modules.
import type { ContainerRequest } from "@microsoft/mxc-sdk/v1";
import type { buildSeatbeltShellRequest } from "./mxc-macos.js";

export type SeatbeltShellRequest = ReturnType<typeof buildSeatbeltShellRequest>["request"];

/**
 * The only environment names a container shell is given. The SDK starts every command under /bin/sh, and macOS's
 * /bin/sh (bash 3.2) imports a function from any `BASH_FUNC_<name>%%` entry, which would stand in for the cwd
 * prelude's own builtins (`read`, `pwd`, `[`). The host builds this request and the supervisor checks it again.
 */
export const SEATBELT_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

export class SeatbeltShellRequestError extends Error {
  constructor(readonly code: "cwd-ungranted" | "proxy-invalid" | "env-invalid", message: string) {
    super(message);
    this.name = "SeatbeltShellRequestError";
  }
}

export function mapSeatbeltShellRequest(wire: SeatbeltShellRequest): ContainerRequest {
  const { process, seatbelt, filesystem, network, runtimeConfig, ui } = wire;
  return {
    command: process.commandLine,
    workingDirectory: process.cwd,
    timeoutMs: process.timeout,
    environment: Object.fromEntries(process.env.map((entry) => {
      const separator = entry.indexOf("=");
      if (separator <= 0) throw new SeatbeltShellRequestError("env-invalid", "Invalid container environment entry");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    })),
    inheritDefaultEnvironment: process.inheritDefaultEnv,
    containment: { type: "seatbelt", config: seatbelt },
    filesystem: {
      readwritePaths: [...filesystem.readwritePaths],
      readonlyPaths: [...filesystem.readonlyPaths],
      deniedPaths: [...filesystem.deniedPaths],
    },
    network: { ...network as ContainerRequest["network"], runtimeConfig },
    ui: { disable: ui.disable, clipboard: ui.clipboard as NonNullable<ContainerRequest["ui"]>["clipboard"], allowInputInjection: ui.injection },
  };
}
