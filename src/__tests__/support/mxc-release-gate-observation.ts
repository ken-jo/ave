import type { MxcReleaseGateObserved } from "../../../scripts/lib/mxc-release-gate-record-format.mjs";

const HELD_IMAGE_IDENTITY = "a".repeat(48);

export const ROW_13_OBSERVATION = {
  heldImageIdentity: HELD_IMAGE_IDENTITY,
  control: { pid: 42, createdAt: "100", identity: HELD_IMAGE_IDENTITY, status: 0, creatorBound: false },
  boundary: { pid: 43, createdAt: "200", identity: HELD_IMAGE_IDENTITY, status: 0, creatorBound: false },
  cleanupVerified: true,
  denyHostSubstitution: "exposed",
} as const satisfies MxcReleaseGateObserved["row13"];
