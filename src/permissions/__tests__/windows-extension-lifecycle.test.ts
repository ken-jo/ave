import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import {
  isWindowsExtensionQuarantined,
  openWindowsExtensionAttempt,
  type WindowsExtensionAttempt,
  windowsExtensionKey,
} from "../windows-extension-lifecycle.js";

const ROUTES = ["host", "mxc", "account", "legacy"] as const;
type Route = typeof ROUTES[number];
const COMPONENTS = ["user MCP", "bundled MCP", "entry child", "hook"] as const;
type Component = typeof COMPONENTS[number];
let componentNumber = 0;

function componentKey(component: Component, id = String(++componentNumber)) {
  switch (component) {
    case "user MCP": return windowsExtensionKey("mcp-stdio", null, id);
    case "bundled MCP": return windowsExtensionKey("mcp-stdio", id, "server");
    case "entry child": return windowsExtensionKey("plugin-child", id, "entry");
    case "hook": return windowsExtensionKey("plugin-hook", id, "hook");
  }
}

function create(attempt: WindowsExtensionAttempt, route: Route, target: () => void = () => {}) {
  return attempt.commitCreate({ route, create: target });
}

function exitEvidence() {
  let report!: (outcome: "verified" | "unconfirmed") => void;
  const exit = new Promise<"verified" | "unconfirmed">(resolve => { report = resolve; });
  return { exit, report };
}

const platform = process.platform;
beforeEach(() => { Object.defineProperty(process, "platform", { value: "win32" }); });
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
});

describe.each(COMPONENTS)("%s route pairs", component => {
  it.each(ROUTES.flatMap(from => ROUTES.map(to => ({ from, to }))))("$from to $to", async ({ from, to }) => {
    const key = componentKey(component);
    const termination = exitEvidence();
    const canRetire = component === "user MCP" || component === "bundled MCP";
    const retire = vi.fn(async () => {});
    const incumbent = openWindowsExtensionAttempt(key, canRetire ? { retire } : undefined);
    if (from === "host") incumbent.enterHost();
    incumbent.commitCreate({ route: from, create: () => {}, bindExit: () => termination.exit });
    const candidate = openWindowsExtensionAttempt(key);
    if (to === "host") candidate.enterHost();
    const strict = from === "host" || to === "host";
    const target = vi.fn();
    expect(candidate.needsHandoff(to)).toBe(strict);
    if (strict) {
      expect(() => create(candidate, to, target)).toThrow();
      if (canRetire) {
        const handingOff = candidate.handoff(to);
        expect(retire).toHaveBeenCalledOnce();
        expect(target).not.toHaveBeenCalled();
        termination.report("verified");
        await handingOff;
      } else {
        await expect(candidate.handoff(to)).rejects.toThrow();
        expect(retire).not.toHaveBeenCalled();
        termination.report("verified");
        await termination.exit;
      }
    }
    create(candidate, to, target);
    expect(target).toHaveBeenCalledOnce();
    if (!strict) termination.report("verified");
  });
});

describe.each(COMPONENTS.slice(1))("%s stable ownership across activations", component => {
  it.each([{ from: "host", to: "mxc" }, { from: "mxc", to: "host" }, { from: "host", to: "host" }] as const)(
    "$from to $to waits for the same component's exit", async ({ from, to }) => {
      const id = String(++componentNumber);
      const prior = openWindowsExtensionAttempt(componentKey(component, id));
      if (from === "host") prior.enterHost();
      const termination = exitEvidence();
      prior.commitCreate({ route: from, create: () => {}, bindExit: () => termination.exit });
      const next = openWindowsExtensionAttempt(componentKey(component, id));
      if (to === "host") next.enterHost();
      const target = vi.fn();
      expect(() => create(next, to, target)).toThrow();
      expect(target).not.toHaveBeenCalled();
      termination.report("verified");
      await termination.exit;
      create(next, to, target);
      expect(target).toHaveBeenCalledOnce();
    },
  );
});

it("refuses another hook at the card and frees a reservation with no target", () => {
  const key = componentKey("hook");
  const first = openWindowsExtensionAttempt(key);
  first.enterHost();
  expect(() => openWindowsExtensionAttempt(key)).toThrow();
  first.abandon();
  const next = openWindowsExtensionAttempt(key);
  next.enterHost();
  expect(() => create(next, "host")).not.toThrow();
});

it.each(["startup", "termination"])("quarantines a lost host %s report across routes", async phase => {
  const key = componentKey("bundled MCP");
  const incumbent = openWindowsExtensionAttempt(key);
  const termination = exitEvidence();
  const authorize = vi.fn();
  incumbent.enterHost();
  incumbent.commitCreate({ route: "host", create: () => {}, authorize, bindExit: () => termination.exit });
  if (phase === "termination") incumbent.stop(() => {});
  termination.report("unconfirmed");
  await termination.exit;
  termination.report("verified");
  expect(authorize).toHaveBeenCalledOnce();
  expect(isWindowsExtensionQuarantined(key)).toBe(true);
  for (const route of ROUTES) expect(() => create(openWindowsExtensionAttempt(key), route)).toThrow();
});

it("blocks a host successor after a lost MXC exit and preserves ordinary MXC admission", async () => {
  const key = componentKey("bundled MCP");
  const incumbent = openWindowsExtensionAttempt(key);
  const termination = exitEvidence();
  incumbent.commitCreate({ route: "mxc", create: () => {}, bindExit: () => termination.exit });
  termination.report("unconfirmed");
  await termination.exit;
  const host = openWindowsExtensionAttempt(key);
  host.enterHost();
  await expect(host.handoff("host")).rejects.toThrow();
  expect(() => create(host, "host")).toThrow();
  host.abandon();
  expect(() => create(openWindowsExtensionAttempt(key), "mxc")).not.toThrow();
});

it("refuses a timed out handoff until a late receipt releases the same id", async () => {
  vi.useFakeTimers();
  const key = componentKey("user MCP");
  const prior = openWindowsExtensionAttempt(key, { retire: async () => {} });
  prior.enterHost();
  const termination = exitEvidence();
  prior.commitCreate({ route: "host", create: () => {}, bindExit: () => termination.exit });
  const candidate = openWindowsExtensionAttempt(key);
  const refused = expect(candidate.handoff("mxc")).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
  await refused;
  candidate.abandon();
  expect(isWindowsExtensionQuarantined(key)).toBe(false);
  const retry = openWindowsExtensionAttempt(key);
  expect(() => create(retry, "mxc")).toThrow();
  termination.report("verified");
  await termination.exit;
  create(retry, "mxc");
});

it("admits parallel MXC hooks and keeps linked and installed ownership separate", () => {
  const events = vi.fn();
  const installed = componentKey("hook");
  const linked = componentKey("hook");
  create(openWindowsExtensionAttempt(installed), "mxc", events);
  create(openWindowsExtensionAttempt(installed), "mxc", events);
  const host = openWindowsExtensionAttempt(linked);
  host.enterHost();
  create(host, "host", events);
  expect(events).toHaveBeenCalledTimes(3);
});
