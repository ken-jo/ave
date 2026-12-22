// Observer configuration and apply require local host authority; the host validates and persists all proposals.
import { CHANNELS } from "../../contract/app-contract.js";
import { hasUserKeyboardIntentPayload, USER_KEYBOARD_REQUIRED } from "../../shared/chat-origin.js";
import {
  parseTailnetObserverConfigView,
  parseTailnetObserverSnapshot,
} from "../../shared/tailnet-observer-config.js";
import { createCoreChannels, createCoreCommands, type CommandBody } from "../core-command.js";
import type { IpcDeps } from "../types.js";

const DISABLED = Object.freeze({
  ok: false as const,
  error: "tailnet-observer-unavailable" as const,
});
const INPUT_INVALID = Object.freeze({
  ok: false as const,
  error: "tailnet-observer-input-invalid" as const,
});
const UNAVAILABLE = Object.freeze({
  ok: false as const,
  error: "tailnet-observer-unavailable" as const,
});

// Preserve stable resolver codes so the renderer can explain listener unavailability.
function rejection(err: unknown): { ok: false; error: string } {
  const code = err instanceof Error ? err.message : "";
  return Object.freeze({
    ok: false as const,
    error: /^[a-z0-9-]+$/.test(code) ? code : "tailnet-observer-write-failed",
  });
}

type Service = NonNullable<IpcDeps["tailnetObserverConfigService"]>;

export function registerTailnetObserverHandlers(deps: IpcDeps): void {
  const service = deps.tailnetObserverConfigService;
  const commands = createCoreCommands();
  const { handleRead, handleChange } = createCoreChannels(commands);
  /** Main refuses what it will not send. That the service is off is the core's answer, and it comes first. */
  const off = commands.command(`${CHANNELS.tailnetObserver.snapshot}:off`, () => service ? null : DISABLED);
  const refused = async (refusal: object) => await off({}) ?? refusal;
  const { snapshot, apply, configureServe, guidedSetup, setOwnDeviceAdmission } = CHANNELS.tailnetObserver;

  handleRead(snapshot, async () => {
    if (!service) return DISABLED;
    try {
      const current = parseTailnetObserverSnapshot(await service.snapshot());
      return current === null ? UNAVAILABLE : { ok: true as const, snapshot: current };
    } catch (err) {
      return rejection(err);
    }
  });

  const change = (channel: string, run: (service: Service, body: CommandBody) => Promise<object>, failed: (err: unknown) => object = rejection) =>
    handleChange(channel, async (body: CommandBody) => {
      if (!service) return DISABLED;
      try {
        return await run(service, body);
      } catch (err) {
        return failed(err);
      }
    }, undefined, payload => hasUserKeyboardIntentPayload(payload) ? undefined : refused(USER_KEYBOARD_REQUIRED));
  const withoutOutput = (err: unknown) => ({ ...rejection(err), output: null });

  change(apply, async (service, body) => {
    const config = parseTailnetObserverConfigView(body.config);
    return config === null ? INPUT_INVALID : { ok: true as const, ...await service.apply(config) };
  });
  // Derive executable and port from host probes; renderer targets must never publish arbitrary listeners.
  change(configureServe, service => service.configureServe(), withoutOutput);
  // Quick setup requires both apply and command authority and derives all configuration in the host.
  change(guidedSetup, service => service.guidedSetup(), withoutOutput);
  // Accept only the boolean choice; derive own-account identity from the desktop probe.
  change(setOwnDeviceAdmission, async (service, { enabled }) => {
    if (typeof enabled !== "boolean") return INPUT_INVALID;
    await service.setOwnDeviceAdmission(enabled);
    return { ok: true as const };
  });
}
