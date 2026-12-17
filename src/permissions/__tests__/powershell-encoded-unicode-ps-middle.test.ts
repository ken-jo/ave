import { it } from "vitest";
import { createEncodedUnicodeFixture, splitCodePointChunks } from "../../__tests__/support/encoded-unicode-fixtures.js";

const fixture = createEncodedUnicodeFixture();
const chunks = splitCodePointChunks(6);

it.each(chunks)("rejects every assigned code point through exact-rule and checkDetailed decision layers (powershell, middle, chunk $chunk/6)", ({ points }) => {
  fixture.assertExhaustiveDecisionRejection("powershell", "middle", points);
});
