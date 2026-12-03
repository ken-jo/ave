import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import {
  isWindowsExtensionQuarantined,
  noteWindowsExtensionCredentialWrite,
  openWindowsExtensionAttempt,
  type WindowsExtensionAttempt,
  windowsExtensionCredentialRevision,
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

function evidence(attempt: WindowsExtensionAttempt, cause = "unsupported") {
  const current = { policy: "initial", plan: {}, capability: 0, membership: 0, loss: 0 };
  attempt.enterHost({
    policyEpoch: () => current.policy,
    backendPlan: () => current.plan,
    sandboxGeneration: () => current.capability + current.membership,
    capabilityGeneration: () => current.capability,
    backendLossEpoch: () => current.loss,
    ...(cause === "limitation" ? { limitationBackendLossEpoch: current.loss } : {}),
    probeCurrent: () => true,
  });
  return current;
}

function create(attempt: WindowsExtensionAttempt, route: Route, target: () => void) {
  attempt.assertCreate(route);
  target();
}

const platform = process.platform;
beforeEach(() => { Object.defineProperty(process, "platform", { value: "win32" }); });
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
});

describe.each(COMPONENTS)("%s reconnect", component => {
  it.each(ROUTES.flatMap(from => ROUTES.map(to => ({ from, to }))))("$from to $to", async ({ from, to }) => {
    const key = componentKey(component);
    const incumbent = openWindowsExtensionAttempt(key);
    if (from === "host") evidence(incumbent);
    const events: string[] = [];
    let reportExit!: () => void;
    const exit = new Promise<void>(resolve => { reportExit = resolve; });
    incumbent.assertCreate(from);
    incumbent.live(async () => {
      events.push("retire");
      await exit;
      incumbent.settle("verified");
      events.push("settle");
    });
    const candidate = openWindowsExtensionAttempt(key);
    if (to === "host") evidence(candidate);
    const strict = from === "host" || to === "host";
    expect(candidate.needsHandoff(to)).toBe(strict);
    const target = vi.fn(() => events.push("assertCreate"));
    const started = candidate.handoff(to).then(() => create(candidate, to, target));
    if (strict) {
      expect(events).toEqual(["retire"]);
      expect(target).not.toHaveBeenCalled();
      reportExit();
    }
    await started;
    candidate.live();
    expect(target).toHaveBeenCalledTimes(1);
    expect(events).toEqual(strict ? ["retire", "settle", "assertCreate"] : ["assertCreate"]);
    incumbent.settle("verified");
    const overlappingRoute = to === "host" ? "legacy" : "host";
    const late = openWindowsExtensionAttempt(key);
    if (overlappingRoute === "host") evidence(late);
    expect(() => create(late, overlappingRoute, target)).toThrow();
    late.abandon();
    expect(target).toHaveBeenCalledTimes(1);
    candidate.settle("verified");
    expect(isWindowsExtensionQuarantined(key)).toBe(false);
  });
});

describe.each(COMPONENTS.slice(1))("%s activation", component => {
  it.each([{ from: "host", to: "mxc" }, { from: "mxc", to: "host" }, { from: "host", to: "host" }] as const)(
    "$from to $to replaces the stable component exactly once", async ({ from, to }) => {
      const id = String(++componentNumber);
      const old = openWindowsExtensionAttempt(componentKey(component, id));
      if (from === "host") evidence(old);
      old.assertCreate(from);
      const retire = vi.fn(async () => old.settle("verified"));
      old.live(retire);
      const replacement = openWindowsExtensionAttempt(componentKey(component, id));
      if (to === "host") evidence(replacement);
      await replacement.handoff(to);
      expect(() => replacement.assertCreate(to)).not.toThrow();
      expect(retire).toHaveBeenCalledTimes(1);
      replacement.settle("verified");
    },
  );
});

it("refuses a concurrent host preflight and abandons a parked reservation", () => {
  const key = componentKey("user MCP");
  const first = openWindowsExtensionAttempt(key);
  evidence(first);
  expect(() => openWindowsExtensionAttempt(key)).toThrow();
  first.abandon();
  const next = openWindowsExtensionAttempt(key);
  evidence(next);
  expect(() => next.assertCreate("host")).not.toThrow();
  next.settle("verified");
});

it.each(["startup", "termination"])("quarantines a lost host %s report on every route", phase => {
  const key = componentKey("bundled MCP");
  const incumbent = openWindowsExtensionAttempt(key);
  evidence(incumbent);
  incumbent.assertCreate("host");
  if (phase === "termination") { incumbent.live(); incumbent.closing(); }
  incumbent.settle("unconfirmed");
  incumbent.settle("verified");
  expect(isWindowsExtensionQuarantined(key)).toBe(true);
  for (const route of ROUTES) {
    const target = vi.fn();
    expect(() => create(openWindowsExtensionAttempt(key), route, target)).toThrow();
    expect(target).not.toHaveBeenCalled();
  }
});

it("refuses a host replacement after lost MXC exit and leaves MXC to its runtime-id gate", async () => {
  const key = componentKey("bundled MCP");
  const incumbent = openWindowsExtensionAttempt(key);
  incumbent.assertCreate("mxc");
  incumbent.live();
  incumbent.settle("unconfirmed");
  const target = vi.fn();
  const host = openWindowsExtensionAttempt(key);
  evidence(host);
  await expect(host.handoff("host")).rejects.toThrow();
  expect(() => create(host, "host", target)).toThrow();
  expect(target).not.toHaveBeenCalled();
  host.abandon();
  const mxc = openWindowsExtensionAttempt(key);
  expect(mxc.needsHandoff("mxc")).toBe(false);
  await mxc.handoff("mxc");
  create(mxc, "mxc", target);
  expect(target).toHaveBeenCalledTimes(1);
  mxc.settle("verified");
});

it("quarantines a predecessor when its exit report misses the deadline", async () => {
  vi.useFakeTimers();
  const key = componentKey("bundled MCP");
  const incumbent = openWindowsExtensionAttempt(key);
  evidence(incumbent);
  incumbent.assertCreate("host");
  incumbent.live(async () => {});
  const next = openWindowsExtensionAttempt(key);
  const handoff = expect(next.handoff("account")).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
  await handoff;
  expect(isWindowsExtensionQuarantined(key)).toBe(true);
  next.abandon();
});

describe.each(["limitation", "unsupported"])("%s host evidence", cause => {
  it.each(["preflight", "card", "handoff", "commit"])("rejects loss during %s", async phase => {
    const key = componentKey("user MCP");
    const incumbent = openWindowsExtensionAttempt(key);
    incumbent.assertCreate("mxc");
    const candidate = openWindowsExtensionAttempt(key);
    const current = evidence(candidate, cause);
    incumbent.live(async () => {
      if (phase === "handoff") current.loss++;
      incumbent.settle("verified");
    });
    if (phase === "preflight" || phase === "card") {
      current.loss++;
      await expect(candidate.handoff("host")).rejects.toThrow();
    } else {
      await candidate.handoff("host");
      if (phase === "commit") current.loss++;
    }
    const target = vi.fn();
    expect(() => create(candidate, "host", target)).toThrow();
    expect(target).not.toHaveBeenCalled();
    candidate.abandon();
  });
});

it.each(["policy before", "policy during", "capability before", "capability during", "capability after", "membership before", "membership during"])(
  "checks %s handoff and only accepts membership change from its retirement", async scenario => {
    const [binding, phase] = scenario.split(" ") as ["policy" | "capability" | "membership", "before" | "during" | "after"];
    const key = componentKey("user MCP");
    const incumbent = openWindowsExtensionAttempt(key);
    incumbent.assertCreate("mxc");
    const candidate = openWindowsExtensionAttempt(key);
    const current = evidence(candidate);
    const change = () => { if (binding === "policy") current.policy = "changed"; else current[binding]++; };
    const retire = vi.fn(async () => {
      if (phase === "during") change();
      incumbent.settle("verified");
    });
    incumbent.live(retire);
    if (phase === "before") {
      change();
      await expect(candidate.handoff("host")).rejects.toThrow();
      expect(retire).not.toHaveBeenCalled();
    } else {
      await candidate.handoff("host");
      if (phase === "after") change();
    }
    const target = vi.fn();
    if (scenario === "membership during") {
      create(candidate, "host", target);
      expect(target).toHaveBeenCalledTimes(1);
      candidate.settle("verified");
    } else {
      expect(() => create(candidate, "host", target)).toThrow();
      expect(target).not.toHaveBeenCalled();
      candidate.abandon();
    }
  },
);

it.each(["set", "clear", "clear-restore", "in-flight"])("rejects credential %s and admits a fresh read", scenario => {
  const key = componentKey("bundled MCP");
  const secretKey = String(key);
  if (scenario === "in-flight") noteWindowsExtensionCredentialWrite(secretKey, "begin");
  const open = () => openWindowsExtensionAttempt(key, {
    credential: { key: secretKey, revision: windowsExtensionCredentialRevision(secretKey) },
  });
  const stale = open();
  evidence(stale);
  if (scenario !== "in-flight") noteWindowsExtensionCredentialWrite(secretKey, "begin");
  noteWindowsExtensionCredentialWrite(secretKey, "end");
  if (scenario === "clear-restore") {
    noteWindowsExtensionCredentialWrite(secretKey, "begin");
    noteWindowsExtensionCredentialWrite(secretKey, "end");
  }
  const target = vi.fn();
  expect(() => create(stale, "host", target)).toThrow();
  expect(target).not.toHaveBeenCalled();
  stale.abandon();
  const fresh = open();
  evidence(fresh);
  create(fresh, "host", target);
  expect(target).toHaveBeenCalledTimes(1);
  fresh.settle("verified");
});

it("allows parallel MXC hooks", () => {
  const key = componentKey("hook");
  const target = vi.fn();
  const invocations = [openWindowsExtensionAttempt(key), openWindowsExtensionAttempt(key)];
  for (const invocation of invocations) {
    create(invocation, "mxc", target);
    invocation.live();
  }
  expect(target).toHaveBeenCalledTimes(2);
  for (const invocation of invocations) invocation.settle("verified");
});

it.each(ROUTES)("refuses a %s hook alongside a live host invocation", route => {
  const key = componentKey("hook");
  const incumbent = openWindowsExtensionAttempt(key);
  evidence(incumbent);
  incumbent.assertCreate("host");
  incumbent.live();
  const next = openWindowsExtensionAttempt(key);
  if (route === "host") evidence(next);
  const target = vi.fn();
  expect(() => create(next, route, target)).toThrow();
  expect(target).not.toHaveBeenCalled();
  next.abandon();
  incumbent.settle("verified");
});
