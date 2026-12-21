import assert from "node:assert/strict";
import { test } from "node:test";
import { openPagePointCandidates } from "../e2e/ui/browser-open-page-points.ts";

// The narrow viewport has about 598px before its 16px scrollbar. Keep the
// 632px page height and exercise the 48dvh dock ceiling with a 0.75rem inset.
const page = { x: 0, y: 0, width: 582, height: 632 };
const dock = { x: 10.5, y: 237.5, width: 577, height: 384 };
const controls = [
  { x: 24, y: 80, width: 180, height: 48 },
  { x: 24, y: 160, width: 220, height: 44 },
];

test("a narrow pane can expose background above a bottom decision dock", () => {
  const blocked = [dock, ...controls];
  const candidates = openPagePointCandidates(page, blocked);
  assert(candidates.length > 0);
  for (const { x, y } of candidates) {
    assert(x >= 16 && x <= page.width - 16 && y >= 16 && y <= page.height - 16);
    assert(blocked.every(rect => x <= rect.x - 16 || x >= rect.x + rect.width + 16
      || y <= rect.y - 16 || y >= rect.y + rect.height + 16));
  }
});

test("a fully covered pane has no exposed candidates", () => {
  assert.deepEqual(openPagePointCandidates(page, [page]), []);
});
