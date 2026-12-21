import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { captureWithInactiveOwner, destroyCaptureOwner } from "../e2e/ui/native-window-capture-activation.ts";

function scenario({ activateAt, failAt, styleFailures = 0, ready = true, observerLost, restoreThrows = false, retryUnavailable } = {}) {
  const events = [];
  let focusable = false;
  let noActivate = true;
  let activated = false;
  let destroyed = false;
  const step = (name) => {
    events.push(name);
    if (name === activateAt) activated = true;
    if (name === failAt) throw new Error(`failed at ${name}`);
  };
  const startObserver = () => {
    if (retryUnavailable && events.includes("hook")) throw new Error("cannot start observer");
    const observer = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    activated = false;
    setImmediate(() => {
      step("hook");
      observer.stdout.write(!ready ? "hook unavailable\n" : noActivate ? "ready\n" : "WS_EX_NOACTIVATE-missing-before-capture\n");
    });
    observer.stdin.on("finish", () => {
      if (observerLost) {
        observer.stdout.end();
        observer.emit("close", 0);
        return;
      }
      step("readback");
      const result = !noActivate ? "WS_EX_NOACTIVATE-not-restored" : activated ? "owner-activated" : "restored";
      observer.stdout.end(`${result}\n`);
      observer.emit("close", result === "restored" ? 0 : 5);
    });
    return observer;
  };
  const capture = captureWithInactiveOwner(startObserver, async (enabled) => {
    if (!enabled && restoreThrows) {
      step("restore");
      throw new Error("restore unavailable");
    }
    focusable = enabled;
    if (!enabled && styleFailures > 0) styleFailures--;
    else noActivate = !enabled;
    await Promise.resolve();
    step(enabled ? "enable" : "restore");
  }, async () => {
    assert.equal(focusable, true);
    step("capture");
    step("png");
    return "frame";
  }, async () => {
    step("destroy");
    destroyed = true;
  });
  return { capture, events, safe: () => destroyed || (!focusable && noActivate) };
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

for (const failAt of ["enable", "capture", "png"]) {
  test(`the native style is checked even after failure at ${failAt}`, async () => {
    const { capture, events } = scenario({ failAt });
    await assert.rejects(capture, new RegExp(`failed at ${failAt}`));
    assert.deepEqual(events.slice(-2), ["restore", "readback"]);
  });
}

test("a silent style failure gets a verified retry and still rejects the frame", async () => {
  const { capture, events, safe } = scenario({ styleFailures: 1 });
  await assert.rejects(capture, /WS_EX_NOACTIVATE-not-restored/);
  assert.deepEqual(events.slice(-5), ["restore", "readback", "restore", "hook", "readback"]);
  assert.ok(safe());
});

for (const failAt of [undefined, "enable", "capture", "png"]) {
  test(`persistent style failure tears down the owner after ${failAt ?? "success"}`, async () => {
    const { capture, events, safe } = scenario({ failAt, styleFailures: 2 });
    await assert.rejects(capture, {
      message: /WS_EX_NOACTIVATE-not-restored/,
      ...(failAt && { cause: new Error(`failed at ${failAt}`) }),
    });
    assert.equal(events.filter(event => event === "restore").length, 2);
    assert.equal(events.at(-1), "destroy");
    assert.ok(safe());
  });
}

test("a setter throwing before the write cannot strand a focusable owner", async () => {
  const { capture, events, safe } = scenario({ restoreThrows: true });
  await assert.rejects(capture, /restore unavailable/);
  assert.deepEqual(events.slice(-4), ["restore", "readback", "restore", "destroy"]);
  assert.ok(safe());
});

test("a clean exit without restoration proof requires teardown if the retry also loses proof", async () => {
  const { capture, events, safe } = scenario({ observerLost: true, styleFailures: 1 });
  await assert.rejects(capture, /no response/);
  assert.deepEqual(events.slice(-4), ["restore", "restore", "hook", "destroy"]);
  assert.ok(safe());
});

test("an unavailable retry observer cannot leave an unverified owner", async () => {
  const { capture, events, safe } = scenario({ styleFailures: 2, retryUnavailable: true });
  await assert.rejects(capture, /cannot start observer/);
  assert.equal(events.at(-1), "destroy");
  assert.ok(safe());
});

test("a setter error after the write still gets a native check and a retry", async () => {
  const { capture, events, safe } = scenario({ failAt: "restore" });
  await assert.rejects(capture, /failed at restore/);
  assert.deepEqual(events.slice(-4), ["restore", "readback", "restore", "destroy"]);
  assert.ok(safe());
});

test("teardown destroys the specified owner", async () => {
  let destroyed = false;
  const owner = { isDestroyed: () => destroyed, destroy: () => { destroyed = true; } };
  await destroyCaptureOwner({
    evaluate: async (fn, id) => fn({ BaseWindow: { fromId: key => key === 7 ? owner : null } }, id),
  }, 7, 4242, async () => assert.fail("Unexpected tree termination"));
  assert.ok(destroyed);
});

for (const disconnected of [true, false]) {
  test(`teardown terminates the owner tree after ${disconnected ? "lost evaluation" : "ineffective destruction"} even if the launcher exited`, async t => {
    let alive = true;
    const probe = t.mock.method(process, "kill", (pid, signal) => {
      assert.deepEqual([pid, signal], [4242, 0]);
      if (!alive) throw Object.assign(new Error("exited"), { code: "ESRCH" });
      return true;
    });
    await destroyCaptureOwner({
      process: () => ({ pid: 17, exitCode: 0, signalCode: null }),
      evaluate: async (fn, id) => {
        if (disconnected) throw new Error("disconnected");
        return fn({ BaseWindow: { fromId: () => ({ isDestroyed: () => false, destroy() {} }) } }, id);
      },
    }, 7, 4242, async (command, args, options) => {
      assert.deepEqual([command, args, options], ["taskkill", ["/pid", "4242", "/T", "/F"], { windowsHide: true }]);
      alive = false;
    });
    assert.equal(alive, false);
    assert.equal(probe.mock.calls.at(-1).error.code, "ESRCH");
  });
}

test("a successful tree kill and launcher exit cannot certify a surviving owner", async t => {
  t.mock.method(process, "kill", () => true);
  await assert.rejects(destroyCaptureOwner({
    evaluate: async () => { throw new Error("disconnected"); },
    process: () => ({ pid: 17, exitCode: 0, signalCode: null }),
  }, 7, 4242, async () => {}), /owner 4242 survived/);
});
