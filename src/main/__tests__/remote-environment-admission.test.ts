import { assert, describe, expect, it } from "vitest";
import { createRemoteEnvironmentAdmission } from "../remote-environment-admission.js";
import type { TailnetShareActorId } from "../tailnet-pairing-share-store.js";

const ACTOR = "actor-owner" as TailnetShareActorId;
const OTHER = "actor-other" as TailnetShareActorId;

function setup() {
  const clock = { now: 1_000 };
  const pairs = new Map([["laptop", "Laptop"], ["mini", "Mini"]]);
  const admission = createRemoteEnvironmentAdmission({
    now: () => clock.now,
    receiver: { pairedName: (id) => pairs.get(id) ?? null, use: (id, actorId) => pairs.has(id) && actorId === ACTOR },
  });
  const enter = (id = "laptop") => {
    const entered = admission.enter(admission.ticket(id), ACTOR);
    assert(entered);
    return entered.cookie;
  };
  return { clock, pairs, admission, enter };
}

describe("admission of a remote environment", () => {
  it("lets a ticket in once, within a minute, for the same account", () => {
    const { clock, admission } = setup();
    const ticket = admission.ticket("laptop");
    expect(admission.enter(ticket, ACTOR)).toMatchObject({ name: "Laptop" });
    expect(admission.enter(ticket, ACTOR)).toBeNull();

    const late = admission.ticket("laptop");
    clock.now += 60_000;
    expect(admission.enter(late, ACTOR)).toBeNull();
    expect(admission.enter(admission.ticket("laptop"), OTHER)).toBeNull();
    expect(admission.enter("A".repeat(43), ACTOR)).toBeNull();
  });

  it("keeps only the newest ticket and the newest session of a computer, in the same environment", () => {
    const { admission, enter } = setup();
    const older = admission.ticket("laptop");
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

  it("ends only the environment whose pairing was cut", () => {
    const { pairs, admission, enter } = setup();
    const laptop = enter("laptop");
    const mini = enter("mini");
    const cut = admission.session(laptop, ACTOR)?.environment.ended;
    const kept = admission.session(mini, ACTOR)?.environment.ended;
    const waiting = admission.ticket("laptop");
    pairs.delete("laptop");
    expect(admission.session(laptop, ACTOR)).toBeNull();
    admission.refresh();
    expect(cut?.aborted).toBe(true);
    expect(kept?.aborted).toBe(false);
    pairs.set("laptop", "Laptop");
    expect(admission.enter(waiting, ACTOR)).toBeNull();
    expect(admission.session(laptop, ACTOR)).toBeNull();
  });
});
