import assert from "node:assert/strict";

export function updaterObservation(log, expected) {
  const messages = log.split("\n").flatMap((line) => {
    try {
      const { msg } = JSON.parse(line);
      return typeof msg === "string" && /^(?:update[- ](?:available|not-available|downloaded|check failed|v)|.*minimumSystemVersion)/u.test(msg)
        ? [msg.slice(0, 400).replace(/https?:\/\/\S+/gu, "[url]")]
        : [];
    } catch {
      return [];
    }
  });
  const offered = messages.flatMap((message) => {
    const match = /^update-available: v(\d+\.\d+\.\d+)$/u.exec(message);
    return match ? [match[1]] : [];
  });
  return { expected, offered, messages };
}

export function requireUpdaterOffer({ expected, offered, messages }) {
  assert.ok(!messages.some((message) => /^update-downloaded/u.test(message)), "Prior client unexpectedly downloaded an update");
  assert.ok(offered.length > 0 && offered.every((version) => version === expected),
    `Expected updater offer ${expected}; observed ${JSON.stringify({ offered, messages })}`);
}

export function isOfficialFeedRead(method, url, upstream) {
  return method === "GET" && url.origin === upstream.origin && url.pathname === upstream.pathname &&
    !url.username && !url.password && !url.hash && /^(?:\?noCache=[0-9a-v]+)?$/u.test(url.search);
}
