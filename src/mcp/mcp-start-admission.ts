import { AsyncLocalStorage } from "node:async_hooks";
import { publishAveHomeAuthority, type AveHomeAuthorityEffect } from "../shared/ave-home-authority.js";
import type { HostFetchTransport } from "../main/host-fetch-guard.js";

const transportStartAdmission = new AsyncLocalStorage<() => void>();

export function withMcpStartAdmission<T>(admit: (() => void) | undefined, action: () => T): T {
  if (process.platform !== "win32" || !admit) return action();
  return transportStartAdmission.run(admit, action);
}

export function getMcpStartAdmission(): (() => void) | undefined {
  return process.platform === "win32" ? transportStartAdmission.getStore() : undefined;
}

/** Admit one synchronous effect start. Asynchronous preparation must take another turn before its effect. */
export function runMcpAdmittedTurn<T>(effect: () => T, admit: AveHomeAuthorityEffect | undefined = getMcpStartAdmission()): T {
  if (admit && process.platform === "win32") return publishAveHomeAuthority(admit, effect);
  admit?.();
  return effect();
}

export function dispatchMcpRequest(transport: typeof fetch & Partial<HostFetchTransport>, input: RequestInfo | URL,
  init: RequestInit | undefined, admit: AveHomeAuthorityEffect | undefined): Promise<Response> {
  if (process.platform === "win32" && admit && transport.sendWithHandoff) {
    const beforeSend = () => runMcpAdmittedTurn(() => undefined, admit);
    return input instanceof Request
      ? transport.sendWithHandoff(input.url, {
        method: input.method, headers: input.headers, body: input.body, credentials: input.credentials,
        signal: input.signal, ...init,
      }, beforeSend)
      : transport.sendWithHandoff(String(input), init ?? {}, beforeSend);
  }
  return runMcpAdmittedTurn(() => transport(input, init), admit);
}
