import { assert, describe, expect, it } from "vitest";
import { isRemoteConnection } from "../../shared/chat-origin.js";
import { createTailnetControllerActor } from "../conversation-command-port.js";
import { remoteControllerAuthorityFor } from "../remote-controller-authority.js";
import { createRemoteEnvironmentAdmission } from "../remote-environment-admission.js";
import type { TailnetShareActorId } from "../tailnet-pairing-share-store.js";

const ACTOR = `tailnet:${"a".repeat(64)}` as TailnetShareActorId;
const OTHER = `tailnet:${"b".repeat(64)}` as TailnetShareActorId;
const LAPTOP = crypto.randomUUID();
const MINI = crypto.randomUUID();

function setup() {
  const clock = { now: 1_000 };
  const owner = { now: ACTOR };
  const pairs = new Map<string, string>([[LAPTOP, "Laptop"], [MINI, "Mini"]]);
  const admission = createRemoteEnvironmentAdmission({
    now: () => clock.now,
    ownerNow: async () => owner.now,
    receiver: { pairedName: (id) => pairs.get(id) ?? null, use: (id, actorId) => pairs.has(id) && actorId === ACTOR },
  });
  const enter = (id: string = LAPTOP) => {
    const entered = admission.enter(admission.ticket(id), ACTOR);
    assert(entered);
    return entered.cookie;
  };
  return { clock, owner, pairs, admission, enter };
}

describe("admission of a remote environment", () => {
  it("lets a ticket in once, within a minute, for the same account", () => {
    const { clock, admission } = setup();
    const ticket = admission.ticket(LAPTOP);
    expect(admission.enter(ticket, ACTOR)).toMatchObject({ name: "Laptop" });
    expect(admission.enter(ticket, ACTOR)).toBeNull();

    const late = admission.ticket(LAPTOP);
    clock.now += 60_000;
    expect(admission.enter(late, ACTOR)).toBeNull();
    expect(admission.enter(admission.ticket(LAPTOP), OTHER)).toBeNull();
    expect(admission.enter("A".repeat(43), ACTOR)).toBeNull();
  });

  it("keeps only the newest ticket and the newest session of a computer, in the same environment", () => {
    const { admission, enter } = setup();
    const older = admission.ticket(LAPTOP);
    const first = admission.session(enter(), ACTOR);
    expect(admission.enter(older, ACTOR)).toBeNull();
    assert(first);
    const second = admission.session(enter(), ACTOR);
    assert(second);
    expect(first.replaced.aborted).toBe(true);
    expect(second.replaced.aborted).toBe(false);
    expect(second.environment).toBe(first.environment);
    expect(second.pageToken).not.toBe(first.pageToken);
  });

  it("refuses a session of another account", () => {
    const { admission, enter } = setup();
    const cookie = enter();
    expect(admission.session(cookie, OTHER)).toBeNull();
    expect(admission.session(cookie, ACTOR)).not.toBeNull();
  });

  it("acts for a remote user who is asked about again, and is nobody once the pairing is cut", async () => {
    const { owner, pairs, admission, enter } = setup();
    const { environment } = admission.session(enter(), ACTOR) ?? {};
    assert(environment);
    const { pairedShare, pairedShareGuard, kind, actorId } = environment.remoteUser;
    assert(pairedShare && pairedShareGuard);
    expect({ kind, actorId }).toEqual({ kind: "tailnet-controller", actorId: ACTOR });
    expect(pairedShareGuard.isCurrent(pairedShare)).toBe(true);
    await expect(pairedShareGuard.refreshCurrent(pairedShare)).resolves.toBe(true);
    // Its cards are answered as at this computer; a phone of the same owner has no such authority.
    expect(isRemoteConnection(remoteControllerAuthorityFor(environment.remoteUser))).toBe(true);
    expect(isRemoteConnection(remoteControllerAuthorityFor(createTailnetControllerActor("a".repeat(64), { pairedShare, pairedShareGuard })))).toBe(false);
    owner.now = OTHER;
    await expect(pairedShareGuard.refreshCurrent(pairedShare)).resolves.toBe(false);
    pairs.delete(LAPTOP);
    expect(pairedShareGuard.isCurrent(pairedShare)).toBe(false);
  });

  it("ends only the environment whose pairing was cut", () => {
    const { pairs, admission, enter } = setup();
    const laptop = enter(LAPTOP);
    const mini = enter(MINI);
    const cut = admission.session(laptop, ACTOR)?.environment.ended;
    const kept = admission.session(mini, ACTOR)?.environment.ended;
    const waiting = admission.ticket(LAPTOP);
    pairs.delete(LAPTOP);
    expect(admission.session(laptop, ACTOR)).toBeNull();
    admission.refresh();
    expect(cut?.aborted).toBe(true);
    expect(kept?.aborted).toBe(false);
    pairs.set(LAPTOP, "Laptop");
    expect(admission.enter(waiting, ACTOR)).toBeNull();
    expect(admission.session(laptop, ACTOR)).toBeNull();
  });
});
