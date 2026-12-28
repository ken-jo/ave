/** Assert exact token strings to catch invalid counts and precision drift. */
import { describe, expect, it } from "vitest";
import { t } from "../../i18n/runtime.js";
import { formatCost, formatTokens, formatTokensExact } from "../cost-format.js";

it("groups exact token counts in the host locale with whole-token rounding", () => {
  const expected = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
  for (const n of [0.1, 0.5, 999.49, 999.5, 1234567.89, Number.MAX_SAFE_INTEGER]) {
    expect(formatTokensExact(n)).toBe(expected.format(n));
  }
  for (const n of [undefined, null, NaN, -1, Infinity]) expect(formatTokensExact(n)).toBe("0");
});

describe("formatTokens", () => {
  it("collapses non-finite and non-positive counts to 0 instead of leaking a raw number", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(-50)).toBe("0");
    expect(formatTokens(Number.NaN)).toBe("0");
    expect(formatTokens(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatTokens(Number.NEGATIVE_INFINITY)).toBe("0");
  });

  it("renders a rounded integer below 1k", () => {
    expect(formatTokens(1)).toBe("1");
    expect(formatTokens(42)).toBe("42");
    expect(formatTokens(42.7)).toBe("43");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(999.4)).toBe("999");
  });

  it("renders X.Xk in the thousands range", () => {
    expect(formatTokens(1_000)).toBe("1.0k");
    expect(formatTokens(1_200)).toBe("1.2k");
    expect(formatTokens(2_000)).toBe("2.0k");
    expect(formatTokens(47_300)).toBe("47.3k");
    expect(formatTokens(999_400)).toBe("999.4k");
  });

  it("renders X.XM at and above a million — one decimal, not two", () => {
    expect(formatTokens(1_000_000)).toBe("1.0M");
    expect(formatTokens(1_200_000)).toBe("1.2M");
    expect(formatTokens(1_234_567)).toBe("1.2M");
    expect(formatTokens(47_300_000)).toBe("47.3M");
    expect(formatTokens(Number.MAX_SAFE_INTEGER)).toBe("9007199254.7M");
  });
});

/** Assert exact precision at every cost step so usage surfaces stay consistent. */
describe("formatCost", () => {
  it("renders exact cost strings across the whole ladder", () => {
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.0005)).toBe("$0.00050");
    expect(formatCost(0.005)).toBe("$0.0050");
    expect(formatCost(0.05)).toBe("$0.050");
    expect(formatCost(0.5)).toBe("$0.500");
    expect(formatCost(1.5)).toBe("$1.50");
    expect(formatCost(1234.5)).toBe("$1,234.50");
  });

  // Use en-US grouping for USD amounts regardless of UI locale.
  it("groups thousands, and does not follow the UI locale to do it", () => {
    expect(formatCost(1000)).toBe("$1,000.00");
    expect(formatCost(1234567.891)).toBe("$1,234,567.89");
    expect(formatCost(999.99)).toBe("$999.99");
  });

  it("collapses a non-positive amount instead of printing $-0.5000", () => {
    expect(formatCost(-0.5)).toBe("$0");
  });

  it("shows a non-finite amount as unknown, never as $0", () => {
    const unknown = t("be_costEstimator.costUnknown");
    expect(formatCost(Number.NaN)).toBe(unknown);
    expect(formatCost(Number.POSITIVE_INFINITY)).toBe(unknown);
    expect(formatCost(Number.NEGATIVE_INFINITY)).toBe(unknown);
  });
});
