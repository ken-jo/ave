interface Bounds { x: number; y: number; width: number; height: number }

export function openPagePointCandidates(bounds: Bounds, blocked: readonly Bounds[]) {
  const margin = 16;
  const left = bounds.x + margin, right = bounds.x + bounds.width - margin;
  const top = bounds.y + margin, bottom = bounds.y + bounds.height - margin;
  if (left >= right || top >= bottom) return [];
  const obstacles = blocked.map(rect => ({
    left: rect.x - margin, right: rect.x + rect.width + margin,
    top: rect.y - margin, bottom: rect.y + rect.height + margin,
  })).filter(rect => rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top);
  // Between consecutive obstacle edges, the covered horizontal intervals stay constant.
  const rows = [...new Set([top, bottom, ...obstacles.flatMap(rect => [
    Math.max(top, rect.top), Math.min(bottom, rect.bottom),
  ])])].sort((a, b) => a - b);
  const candidates = [];
  let start = top;
  for (const end of rows.slice(1)) {
    const y = (start + end) / 2;
    const active = obstacles.filter(rect => y > rect.top && y < rect.bottom).sort((a, b) => a.left - b.left);
    let cursor = left;
    for (const rect of [...active, { left: right, right }]) {
      if (rect.left > cursor) {
        candidates.push({ x: (cursor + rect.left) / 2, y, area: (rect.left - cursor) * (end - start) });
      }
      cursor = Math.max(cursor, rect.right);
    }
    start = end;
  }
  return candidates.sort((a, b) => b.area - a.area).map(({ x, y }) => ({ x, y }));
}
