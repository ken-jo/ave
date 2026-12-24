import type { createOwnComputers } from "../../main/own-computers.js";

/** For tests about pairing and work: no computer opens another one. */
export const NO_REMOTE_ENVIRONMENTS: Pick<Parameters<typeof createOwnComputers>[0], "environments" | "createViews"> = {
  environments: { answer: () => { throw new Error("no computer is opened here"); }, use: () => null, subscribe: () => undefined },
  createViews: () => ({ open: async () => ({ ok: false, error: "not-available" }), keep: () => undefined }),
};
