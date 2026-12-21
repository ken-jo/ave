import assert from "node:assert/strict";
import { test } from "node:test";
import { unscaledAreaCaptureSize } from "../e2e/ui/browser-area-capture-size.ts";

test("an integral CSS drag keeps its unscaled size", () => {
  assert.deepEqual(unscaledAreaCaptureSize({ x: 300, y: 300 }, { x: 460, y: 400 }, 1), { width: 160, height: 100 });
});

test("a fractional CSS drag rounds outward independently of bitmap density", () => {
  assert.deepEqual(
    unscaledAreaCaptureSize({ x: 300, y: 300 }, { x: 460.00006, y: 400 }, 1),
    { width: 161, height: 100 },
  );
});
