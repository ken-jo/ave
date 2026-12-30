import { describe, expect, it } from "vitest";
import {
  BASE_TOOL_CALLS_PER_ROUND,
  MAX_AGENT_SPAWNS_PER_ROUND,
  MAX_TOOL_CALLS_PER_ROUND,
  SUBAGENT_MAX_ROUNDS_DEFAULT,
  SUBAGENT_MAX_ROUNDS_MIN,
} from "../subagent-policy.js";

describe("sub-agent orchestration policy", () => {
  it("allows up to ten agent_spawn calls in one assistant round", () => {
    expect(MAX_AGENT_SPAWNS_PER_ROUND).toBe(10);
  });

  it("keeps the ordinary tool budget independent of delegation", () => {
    expect(BASE_TOOL_CALLS_PER_ROUND).toBe(5);
    expect(MAX_TOOL_CALLS_PER_ROUND).toBe(32);
  });

  it("keeps the round budget floor at one so an agent can always finish a tool round-trip", () => {
    expect(SUBAGENT_MAX_ROUNDS_MIN).toBe(1);
  });

  it("pins the shipped round budget default at 60", () => {
    expect(SUBAGENT_MAX_ROUNDS_DEFAULT).toBe(60);
  });
});
