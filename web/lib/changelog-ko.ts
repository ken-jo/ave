import type { ChangeBlock, Release } from "./changelog.js";
import { enclosingRepository, extensionApproval, hostApproval } from "./permission-copy.js";

// Keep the original headings and references when a release needs more detail on the site.
const summaries = new Map([
  ["‘상위 저장소 포함’은 기본으로 켜집니다.", enclosingRepository.ko],
  ["격리 요청과 호스트 실행에 별도 승인 규칙을 적용합니다.", "macOS는 Seatbelt, Linux는 bubblewrap으로 셸을 격리합니다. " + hostApproval.ko + " " + extensionApproval.ko],
]);

export function koreanBlocks(release: Release): ChangeBlock[] {
  if (release.name !== "v0.16.0") return release.blocks;
  const pending = new Map(summaries);
  const blocks = release.blocks.map((block): ChangeBlock => {
    if (block.kind !== "list") return block;
    const items = block.items.map((item) => {
      const [heading, body] = item.text;
      const title = heading?.t === "strong" ? heading.c[0] : undefined;
      if (title?.t !== "text" || !pending.has(title.v)) return item;
      const refs = body?.t === "text" && body.v.match(/ \(#\d+(?:, #\d+)*\)$/u);
      if (!heading || !refs || item.text.length !== 2) throw new Error("Unexpected release note format for " + title.v);
      const summary = pending.get(title.v);
      pending.delete(title.v);
      return { ...item, text: [heading, { t: "text" as const, v: " " + summary + refs[0] }] };
    });
    return { ...block, items };
  });
  if (pending.size) throw new Error("Missing release notes for " + [...pending.keys()].join(", "));
  return blocks;
}
