import { it } from "vitest";
import { assignedRejectedCodePoints, createEncodedUnicodeFixture } from "../../__tests__/support/encoded-unicode-fixtures.js";

const fixture = createEncodedUnicodeFixture();
const midpoint = Math.ceil(assignedRejectedCodePoints.length / 2);

it.each([
  ["first", assignedRejectedCodePoints.slice(0, midpoint)],
  ["second", assignedRejectedCodePoints.slice(midpoint)],
] as const)("rejects every assigned code point through exact-rule and rule-decision layers (bash, middle, %s half)", (_half, points) => {
  fixture.assertExhaustiveDecisionRejection("bash", "middle", points);
}, 120_000);
