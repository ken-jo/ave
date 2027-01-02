// Suites that spawn real processes, stamp ACLs or run the real OS sandbox. The native project collects them.
export const NATIVE_TIER_TESTS = [
  "src/permissions/__tests__/os-sandbox-mxc-egress.test.ts",
  "src/permissions/__tests__/os-sandbox-mxc-proxy.test.ts",
  "src/permissions/__tests__/container-route-unswitched.test.ts",
  "src/permissions/__tests__/mxc-extension-admission.windows.test.ts",
  "src/permissions/__tests__/mxc-existing-names.native.test.ts",
  "src/permissions/__tests__/mxc-extension-native.integration.test.ts",
  "src/permissions/__tests__/contained-path-runtime.native.integration.test.ts",
  "src/mcp/__tests__/mcp-settings-windows-holder.native.test.ts",
  "src/hooks/__tests__/windows-hook-start.native.test.ts",
  "src/permissions/__tests__/sealed-dependency-worker.native.test.ts",
  "src/permissions/__tests__/mxc-runtime-root-floor.test.ts",
  "src/permissions/__tests__/mxc-runtime-root.test.ts",
  "src/permissions/__tests__/mxc-macos-boundary.native.test.ts",
  "src/permissions/__tests__/mxc-runtime-root-session.native.test.ts",
  "src/permissions/__tests__/mxc-linux-boundary.native.test.ts",
  "src/permissions/__tests__/mxc-linux-filter-helper.native.test.ts",
  "src/permissions/__tests__/mxc-linux-holder-boundary.native.test.ts",
  "src/permissions/__tests__/mxc-linux-holder-canary.native.test.ts",
  "src/permissions/__tests__/mxc-linux-holder-ready.native.test.ts",
  "src/plugins/isolation/__tests__/confined-plugin-child.test.ts",
  "src/sandbox/__tests__/mxc-runtime-grant.windows.test.ts",
  "src/shared/__tests__/ave-home-boundaries.windows.test.ts",
  "src/shared/__tests__/ave-home-configuration-read.windows.test.ts",
  "src/tools/__tests__/bash-background-home.native.test.ts",
];

const VITEST_TIERS = ["default", "native"];
const UNSET_TIERS = ["default", "native"];

/** AVE_VITEST_TIERS as a set; unset selects the default and native projects. */
export function selectedVitestTiers(value = process.env.AVE_VITEST_TIERS) {
  if (value === undefined) return new Set(UNSET_TIERS);
  const tiers = value.split(",").map(tier => tier.trim()).filter(Boolean);
  if (tiers.length === 0) throw new Error("AVE_VITEST_TIERS must name at least one tier");
  for (const tier of tiers) {
    if (!VITEST_TIERS.includes(tier)) throw new Error(`AVE_VITEST_TIERS names an unknown tier: ${JSON.stringify(tier)}`);
  }
  return new Set(tiers);
}

export function vitestTierEnabled(tier, value) {
  return selectedVitestTiers(value).has(tier);
}
