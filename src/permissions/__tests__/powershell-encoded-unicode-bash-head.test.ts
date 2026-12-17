import { it } from "vitest";
import { assignedRejectedCodePoints, createEncodedUnicodeFixture } from "../../__tests__/support/encoded-unicode-fixtures.js";

const fixture = createEncodedUnicodeFixture();
const midpoint = Math.ceil(assignedRejectedCodePoints.length / 2);

it.each([
  ["first", assignedRejectedCodePoints.slice(0, midpoint)],
  ["second", assignedRejectedCodePoints.slice(midpoint)],
] as const)("rejects every assigned code point through exact-rule and rule-decision layers (bash, head, %s half)", (_half, points) => {
  fixture.assertExhaustiveDecisionRejection("bash", "head", points);
}, 120_000);
