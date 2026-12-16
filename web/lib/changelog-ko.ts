import type { ChangeBlock, Release } from "./changelog.js";
import { enclosingRepository, extensionApproval, hostApproval } from "./permission-copy.js";

// Keep the original headings and references when a release needs more detail on the site.
const summaries = new Map([
  ["‘상위 저장소 포함’은 기본으로 켜집니다.", enclosingRepository.ko],
  ["격리 요청과 호스트 실행에 별도 승인 규칙을 적용합니다.", "macOS는 Seatbelt, Linux는 bubblewrap으로 셸을 격리합니다. " + hostApproval.ko + " " + extensionApproval.ko],
  ["단계 작업 공간과 루틴 실패 안내를 보완했습니다.", "선택한 프로젝트를 원본으로 삼아 단계마다 별도 작업 공간을 준비합니다. 각 단계는 Git 작업 트리 또는 지정한 입력 파일을 복사한 폴더에서 실행됩니다. Git 작업 트리에는 조건에 맞는 무시된 항목을 직접 지정한 경우에만 포함합니다. Git LFS 작업도 처리합니다. 차단된 루틴이나 단계는 실패 이유를 표시하고 해당 카드로 이동할 수 있습니다."],
]);

export function koreanBlocks(release: Release): ChangeBlock[] {
  if (release.name !== "v0.16.0") return release.blocks;
  const pending = new Set(summaries.keys());
  const blocks = release.blocks.map((block): ChangeBlock => {
    if (block.kind !== "list") return block;
    const items = block.items.map((item) => {
      const [heading, body] = item.text;
      const title = heading?.t === "strong" ? heading.c[0] : undefined;
      if (title?.t !== "text") return item;
      const summary = summaries.get(title.v);
      if (summary === undefined) return item;
      if (!pending.delete(title.v)) throw new Error("Duplicate release note for " + title.v);
      const refs = body?.t === "text" && body.v.match(/ \(#\d+(?:, #\d+)*\)$/u);
      if (!heading || !refs || item.text.length !== 2) throw new Error("Unexpected release note format for " + title.v);
      return { ...item, text: [heading, { t: "text" as const, v: " " + summary + refs[0] }] };
    });
    return { ...block, items };
  });
  if (pending.size) throw new Error("Missing release notes for " + [...pending].join(", "));
  return blocks;
}
