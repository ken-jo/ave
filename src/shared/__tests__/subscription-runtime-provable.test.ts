import { describe, expect, it } from "vitest";
import { isSubscriptionRuntimeProvableOnUse } from "../subscription-runtime.js";

describe("isSubscriptionRuntimeProvableOnUse", () => {
  it.each([
    ["codex", "ready", "connected", true],
    ["claude-code", "ready", "connected", true],
    ["claude-code", "unverified", "connected", true],
    ["claude-code", "unverified", "signed-out", false],
    ["claude-code", "unverified", "unknown", true],
    ["claude-code", "ready", "pending", false],
    ["claude-code", "not-configured", "connected", false],
    ["claude-code", "unavailable", "connected", false],
    ["kimi-code", "unverified", "unknown", true],
    ["grok-build", "unverified", "unknown", true],
    ["kimi-code", "unverified", "signed-out", false],
    ["kimi-code", "ready", "unknown", false],
    ["grok-build", "not-configured", "unknown", false],
    ["grok-build", "unavailable", "unknown", false],
  ] as const)("%s, %s, %s: %s", (_provider, runtime, connection, provable) => {
    expect(isSubscriptionRuntimeProvableOnUse({ runtime, connection })).toBe(provable);
  });
});
