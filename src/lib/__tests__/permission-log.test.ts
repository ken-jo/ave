import { expect, it, onTestFinished, vi } from "vitest";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { fixtureSecret } from "../../audit/__tests__/secret-fixtures.js";
import { redactForLLM } from "../../audit/dlp-filter.js";
import * as dlp from "../../shared/dlp.js";
import { createPermissionCorrelationId, permissionLogId } from "../permission-log.js";

const CARD_UUID = "c8de5e75-4faf-4483-9442-006329248094";
const PHONE_UUID = "aaaaaaaa-aaaa-4010-8123-4567bbbbbbbb";
const COMPACT_STAGE_ID = "aaaaaaaaaaaa401081234567bbbbbbbb";
const PROPOSAL_ID = `proposal-${CARD_UUID}`;
const CREDENTIAL = fixtureSecret("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789");
const { maskSensitiveData } = dlp;
const events = trackPermissionEvents();

it.each([
  ["runId", "uuid", CARD_UUID],
  ["auditId", "uuid", CARD_UUID],
  ["attachmentId", "uuid", CARD_UUID],
  ["invocationId", "uuid", CARD_UUID],
  ["turnId", "uuid", CARD_UUID],
  ["ticketId", "uuid", CARD_UUID],
  ["sessionId", "session", PHONE_UUID],
  ["templateId", "uuid", PHONE_UUID],
  ["outputId", "uuid", PHONE_UUID],
  ["requestId", "uuid", PHONE_UUID],
  ["messageId", "uuid", PHONE_UUID],
  ["childSessionId", "session", `sub-deadbeef-${PHONE_UUID}`],
  ["sessionId", "session", `a2a-wire-deadbeef-${CARD_UUID}`],
  ["stageId", "workflow-stage", COMPACT_STAGE_ID],
  ["sourceId", "local-source", `local-${COMPACT_STAGE_ID}`],
  ["graphHash", "graph-hash", COMPACT_STAGE_ID.repeat(2)],
  ["proposalId", "workflow-proposal", PROPOSAL_ID],
  ["slot", "quarantine-slot", `2026-01-02T03-04-05-678Z-deadbeefcafe-${CARD_UUID}`],
  ["sessionId", "session", `work-board:${CARD_UUID}`],
  ["sessionId", "session", `workflow-output:1:${CARD_UUID}:${PHONE_UUID}`],
  ["runId", "uuid", CARD_UUID.toUpperCase()],
] as const)("retains %s using %s for %s", (_field, format, value) => {
  expect(maskSensitiveData(value, { pii: false }).detections).toEqual([]);
  expect(maskSensitiveData(value).detections.length).toBeGreaterThan(0);
  expect(permissionLogId(value)).toBeUndefined();
  expect(permissionLogId(value, format)).toBe(value);
});

it.each([
  ["unparsed work item", "work-item", "4111111111111111"],
  ["phone", "uuid", "010-8123-4567"],
  ["card", "uuid", "4111-1111-1111-1111"],
  ["email", "session", "person@example.invalid"],
  ["credential", "uuid", CREDENTIAL],
  ["extra prefix", "uuid", `prefix-${CARD_UUID}`],
  ["extra suffix", "uuid", `${CARD_UUID}-suffix`],
  ["bad namespace tag", "session", `sub-deadbeeg-${PHONE_UUID}`],
  ["bad UUID variant", "uuid", "aaaaaaaa-aaaa-4010-1123-4567bbbbbbbb"],
  ["bad compact version", "workflow-stage", "aaaaaaaaaaaa001081234567bbbbbbbb"],
  ["compact stage in another field", "uuid", COMPACT_STAGE_ID],
  ["short local source", "local-source", `local-${COMPACT_STAGE_ID.slice(1)}`],
  ["short graph hash", "graph-hash", COMPACT_STAGE_ID.repeat(2).slice(1)],
  ["proposal in another field", "session", PROPOSAL_ID],
  ["numeric work-board label", "session", "work-board:1"],
  ["unknown scope", "session", `other:${CARD_UUID}`],
  ["extra scope segments", "session", `work-board:${CARD_UUID}:${PHONE_UUID}`],
  ["zero item", "session", `workflow-output:0:${CARD_UUID}:${PHONE_UUID}`],
  ["unsafe item", "session", `workflow-output:9007199254740992:${CARD_UUID}:${PHONE_UUID}`],
  ["malformed item", "session", `workflow-output:01:${CARD_UUID}:${PHONE_UUID}`],
  ["malformed invocation", "session", `workflow-output:1:${CARD_UUID}:invocation`],
  ["wrong slot digest", "quarantine-slot", `2026-01-02T03-04-05-678Z-DEADBEEFCAFE-${CARD_UUID}`],
  ["control character", "uuid", `${CARD_UUID}\n`],
  ["whitespace", "session", `work-board:${CARD_UUID} `],
  ["overlength value", "session", "x".repeat(129)],
] as const)("omits %s", (_label, format, value) => {
  expect(permissionLogId(value, format)).toBeUndefined();
});

it("omits a structural ID when the credential scan detects a secret", () => {
  const credentialResult = maskSensitiveData(CREDENTIAL, { pii: false });
  expect(credentialResult.detections).toHaveLength(1);
  const scan = vi.spyOn(dlp, "maskSensitiveData").mockReturnValueOnce(credentialResult);
  onTestFinished(() => scan.mockRestore());

  expect(permissionLogId(CARD_UUID, "uuid")).toBeUndefined();
  expect(scan).toHaveBeenCalledWith(CARD_UUID, { pii: false });
});

it("keeps strict labels and safe tokens subject to the original rules", () => {
  expect(maskSensitiveData(CREDENTIAL, { pii: false }).detections.length).toBeGreaterThan(0);
  expect(permissionLogId(CREDENTIAL)).toBeUndefined();
  expect(permissionLogId(CARD_UUID)).toBeUndefined();
  expect(permissionLogId("a", "workflow-stage")).toBe("a");
  expect(permissionLogId("step-1")).toBe("step-1");
  const ledgerId = createPermissionCorrelationId();
  expect(permissionLogId(ledgerId)).toBe(ledgerId);
  expect(permissionLogId("x".repeat(128))).toBe("x".repeat(128));
});

it.each([CARD_UUID, PHONE_UUID])("still masks %s in text and correlates the redaction event", (value) => {
  const text = `The input contains ${value} in text.`;
  expect(maskSensitiveData(text).masked).not.toContain(value);
  expect(redactForLLM(text, value).redacted).not.toContain(value);
  expect(events()).toEqual([{ event: "dlp_redaction", turnId: value, totalRedactions: 1 }]);
});
