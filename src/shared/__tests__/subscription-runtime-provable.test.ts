import { describe, expect, it } from "vitest";
import { isSubscriptionRuntimeProvableOnUse } from "../subscription-runtime.js";

describe("isSubscriptionRuntimeProvableOnUse", () => {
  it.each([
    ["codex", "ready", "connected", true],
    ["claude-code", "ready", "connected", true],
    ["claude-code", "unverified", "connected", true],
    ["claude-code", "unverified", "signed-out", false],
    ["claude-code", "unverified", "unknown", false],
    ["claude-code", "ready", "pending", false],
    ["claude-code", "not-configured", "connected", false],
    ["claude-code", "unavailable", "connected", false],
    ["kimi-code", "unverified", "connected", false],
    ["grok-build", "unverified", "connected", false],
  ] as const)("%s, %s, %s: %s", (provider, runtime, connection, provable) => {
    expect(isSubscriptionRuntimeProvableOnUse({ provider, runtime, connection })).toBe(provable);
  });
});
