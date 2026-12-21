import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { captureWithInactiveOwner } from "../e2e/ui/native-window-capture-activation.ts";

function scenario({ activateAt, failAt, styleWriteFails, ready = true, observerLost } = {}) {
  const observer = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const events = [];
  let focusable = false;
  let noActivate = true;
  let activated = false;
  const step = (name) => {
    events.push(name);
    if (name === activateAt) activated = true;
    if (name === failAt) throw new Error(`failed at ${name}`);
  };
  setImmediate(() => {
    step("hook");
    observer.stdout.write(ready ? "ready\n" : "hook unavailable\n");
  });
  observer.stdin.on("finish", () => {
    if (observerLost) {
      observer.stdout.end();
      observer.emit("close", 0);
      return;
    }
    step("readback");
    assert.equal(focusable, false);
    const result = !noActivate ? "WS_EX_NOACTIVATE-not-restored" : activated ? "owner-activated" : "restored";
    observer.stdout.end(`${result}\n`);
    observer.emit("close", result === "restored" ? 0 : 5);
  });
  const capture = captureWithInactiveOwner(observer, async (enabled) => {
    focusable = enabled;
    if (enabled || !styleWriteFails) noActivate = !enabled;
    await Promise.resolve();
    step(enabled ? "enable" : "restore");
  }, async () => {
    assert.equal(focusable, true);
    step("capture");
    step("png");
    return "frame";
  });
  return { capture, events };
}

test("the hook brackets setup, capture, PNG writing and restoration", async () => {
  const { capture, events } = scenario();
  assert.equal(await capture, "frame");
  assert.deepEqual(events, ["hook", "enable", "capture", "png", "restore", "readback"]);
});

test("an unavailable hook prevents the focusability change", async () => {
  const { capture, events } = scenario({ ready: false });
  await assert.rejects(capture, /hook unavailable/);
  assert.ok(!events.includes("enable"));
});

for (const activateAt of ["enable", "png", "restore"]) {
  test(`transient activation during ${activateAt} rejects the frame`, async () => {
    await assert.rejects(scenario({ activateAt }).capture, /owner-activated/);
  });
}

for (const failAt of ["enable", "capture", "restore"]) {
  test(`the native style is checked even after failure at ${failAt}`, async () => {
    const { capture, events } = scenario({ failAt });
    await assert.rejects(capture, new RegExp(`failed at ${failAt}`));
    assert.deepEqual(events.slice(-2), ["restore", "readback"]);
  });
}

test("a cleared widget flag cannot hide a missing native style", async () => {
  await assert.rejects(scenario({ styleWriteFails: true }).capture, /WS_EX_NOACTIVATE-not-restored/);
});

test("a failed readback reports the capture error as its cause", async () => {
  await assert.rejects(scenario({ failAt: "capture", styleWriteFails: true }).capture, {
    message: /WS_EX_NOACTIVATE-not-restored/, cause: new Error("failed at capture"),
  });
});

test("a clean exit without a positive restoration check fails closed", async () => {
  await assert.rejects(scenario({ observerLost: true }).capture, /no response/);
});
