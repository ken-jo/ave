import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import type BetterSqlite3 from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deferred } from "../../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";

// Count note-file opens: the memory manager opens note files only through this primitive.
const opens = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../shared/ave-home-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/ave-home-authority.js")>();
  return {
    ...actual,
    openReadOnlyFileSync: (...args: Parameters<typeof actual.openReadOnlyFileSync>) => {
      opens.count += 1;
      return actual.openReadOnlyFileSync(...args);
    },
  };
});

const { MemoryManager } = await import("../../memory-manager.js");
type Manager = InstanceType<typeof MemoryManager>;
type SaveOptions = Parameters<Manager["saveMemory"]>[2];
import { decodeVector, encodeVector, type MemoryEmbeddingProvider } from "../embedding-provider.js";
import { QUERY_EMBEDDING_DEADLINE_MS } from "../memory-retrieval-index.js";

const ALPHA = { projectRoot: "C:\\workspace\\alpha", projectName: "alpha" };
const BETA = { projectRoot: "C:\\workspace\\beta", projectName: "beta" };

let dir: string;
let managers: Manager[];

function manager(options?: ConstructorParameters<typeof MemoryManager>[0]): Manager {
  const created = new MemoryManager({ aveDir: dir, ...options });
  managers.push(created);
  return created;
}

const titles = (selection: { entries: Array<{ title: string }> }) => selection.entries.map((entry) => entry.title);
const dbPath = () => join(dir, "search", "memory-index.db");
const notePath = (filename: string) => join(dir, "memories", filename);

async function save(target: Manager, title: string, content: string, options: SaveOptions = {}) {
  return (await target.saveMemory(title, content, { kind: "fact", source: "user", ...options }, "user")).entry;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ave-memory-retrieval-"));
  managers = [];
  opens.count = 0;
});

afterEach(async () => {
  for (const created of managers) {
    created.stopPersistentContextWatcher();
    created.sessions.closeSearchIndex();
  }
  await cleanupTmpDir(dir);
});

describe("memory retrieval — lexical index", () => {
  it("matches Korean particle forms and English inflections that substring scoring missed", async () => {
    const memory = manager();
    await save(memory, "테스트 실행 명령", "이 저장소의 테스트는 bun run test:vitest 로 실행한다.");
    await save(memory, "Meeting hours", "Do not schedule meetings before 10am.");
    await save(memory, "커피 취향", "사용자는 핸드드립 커피를 좋아한다.");

    expect(titles(memory.selectRelevantMemories("테스트를 실행하려면?"))).toEqual(["테스트 실행 명령"]);
    expect(titles(memory.selectRelevantMemories("scheduled meeting slots"))).toEqual(["Meeting hours"]);
  });

  it("ignores question words alone for injection but still searches their literal text", async () => {
    const memory = manager();
    await save(memory, "Team color", "Our color is turquoise.");
    expect(titles(memory.selectRelevantMemories("What is gravity?"))).toEqual([]);
    expect(memory.searchModelVisibleMemories("is").map((entry) => entry.title)).toEqual(["Team color"]);
    expect(titles(memory.selectRelevantMemories("What is turquoise?"))).toEqual(["Team color"]);
    expect(titles(memory.selectRelevantMemories("Which is it?", { previousTurns: ["turquoise"] }))).toEqual(["Team color"]);
    await save(memory, "Always", "Keep replies short.", { pinned: true });
    expect(titles(memory.selectRelevantMemories("What is gravity?"))).toEqual(["Always"]);
  });

  it("does not inject incidental matches for general questions or hide pins or explicit results", async () => {
    const memory = manager();
    await save(memory, "Stars display", "Keep this chart blue.");
    await save(memory, "Style", "Prefer diagrams.", { pinned: true });
    await save(memory, "Other", "Private reminder.", { pinned: true, ...BETA });
    expect(titles(memory.selectRelevantMemories("Why do stars twinkle?", ALPHA))).toEqual(["Style"]);
    expect(memory.searchModelVisibleMemories("stars", ALPHA).map((entry) => entry.title)).toContain("Stars display");
    expect(titles(memory.selectRelevantMemories("What is our stars display?", ALPHA))).toContain("Stars display");
  });

  it("still retrieves the full title of a named fact on a standalone question", async () => {
    const memory = manager();
    await save(memory, "Orchestra arrival time", "Eight.", ALPHA);
    await save(memory, "Arrival time", "Two.", ALPHA);
    await save(memory, "Orchestra arrival time", "Nine.", BETA);
    const selection = memory.selectRelevantMemories("What is the orchestra arrival time?", ALPHA);
    expect(titles(selection)).toEqual(["Orchestra arrival time"]);
    expect(selection.context).toContain("Eight.");
    expect(selection.context).not.toContain("Nine.");
  });

  it("grounds troubleshooting in a subject, not an incidental possessive", async () => {
    const memory = manager();
    await save(memory, "Lighting", "Check my first connection with the switch on.", ALPHA);
    await save(memory, "Webcam pairing", "Use the side port.", BETA);
    const query = "My webcam won't connect. What should I check first?";
    expect(titles(memory.selectRelevantMemories(query, ALPHA))).toEqual([]);
    await save(memory, "Always", "Use short sentences.", { ...ALPHA, pinned: true });
    expect(titles(memory.selectRelevantMemories(query, ALPHA))).toEqual(["Always"]);
    await save(memory, "Webcam pairing", "Try the rear port.", ALPHA);
    expect(titles(memory.selectRelevantMemories(query, ALPHA))).toContain("Webcam pairing");
    expect(memory.searchModelVisibleMemories("connection", ALPHA).map(n => n.title)).toContain("Lighting");
  });

  it("keeps troubleshooting tied to earlier turns or a relevant technical heading", async () => {
    const memory = manager();
    await save(memory, "작업 원칙", "먼저 보고 내용을 저장해.", ALPHA);
    const query = "로그를 보고 싶어. 무슨 명령을 쓰면 될까?";
    expect(titles(memory.selectRelevantMemories(query, ALPHA))).toEqual([]);
    expect(titles(memory.selectRelevantMemories(query, { ...ALPHA, previousTurns: ["작업 원칙"] }))).toContain("작업 원칙");
    await save(memory, "로그 출력", "진단 패널을 열어.", ALPHA);
    expect(titles(memory.selectRelevantMemories(query, ALPHA))).toContain("로그 출력");
  });

  it("recognizes an affected subject in the note body across languages", async () => {
    const memory = manager();
    await save(memory, "사무실", "데이터베이스 설정은 관리 도구에서 확인해.", ALPHA);
    expect(titles(memory.selectRelevantMemories("My database won't open. What can I try?", ALPHA))).toContain("사무실");
  });

  it.each([
    ["Setup checklist", "The webcam only works on the rear port.", "My webcam won't connect. What should I check first?"],
    ["장비 정리", "스캐너의 연결이 끊어지면 벽 쪽 전원선을 확인한다.", "스캐너 연결이 자꾸 끊겨. 무엇을 점검하지?"],
    ["기기 등록", "화상 회의 마이크가 끊어지면 두 번째 단자를 선택해.", "회의 마이크 오류는 어떻게 해결할까?"],
  ])("recovers a troubleshooting subject under a generic title: %s", async (title, content, query) => {
    const memory = manager();
    await save(memory, title, content, ALPHA);
    await save(memory, "Other project", content, BETA);
    expect(titles(memory.selectRelevantMemories(query, ALPHA))).toEqual([title]);
  });

  it("filters question words before stemming without discarding uppercase acronyms", async () => {
    const memory = manager();
    await save(memory, "Desk", "Where we keep spare cables.");
    await save(memory, "CAN", "Controller area network.");
    expect(titles(memory.selectRelevantMemories("Where can penguins swim?"))).toEqual([]);
    expect(titles(memory.selectRelevantMemories("CAN"))).toEqual(["CAN"]);
  });

  it("uses bilingual subject evidence only for prompt selection, in the current project", async () => {
    const memory = manager();
    await save(memory, "Hotel reservation", "Book a quiet room.", ALPHA);
    await save(memory, "Hotel reservation", "Another project.", BETA);
    await save(memory, "글자 크기", "열두 포인트.", ALPHA);
    expect(titles(memory.selectRelevantMemories("호텔 예약은?", ALPHA))).toEqual(["Hotel reservation"]);
    expect(titles(memory.selectRelevantMemories("호텔 예약은?", { ...ALPHA, previousTurns: ["안녕하세요"] }))).toEqual(["Hotel reservation"]);
    expect(titles(memory.selectRelevantMemories("font size", ALPHA))).toEqual(["글자 크기"]);
    expect(memory.searchModelVisibleMemories("호텔 예약", ALPHA)).toEqual([]);
    expect(titles(memory.selectRelevantMemories("font size", BETA))).toEqual([]);
    await save(memory, "Hotel reservation", "Spare keys.", ALPHA);
    expect(titles(memory.selectRelevantMemories("예약", ALPHA))).toEqual(["Hotel reservation"]);
  });

  it("can change topics across languages without carrying the previous subject", async () => {
    const memory = manager();
    await save(memory, "Shipping cost", "Free above thirty.");
    await save(memory, "Backup", "Weekly.");
    expect(titles(memory.selectRelevantMemories("배송비", { previousTurns: ["backup"] }))).toEqual(["Shipping cost"]);
  });

  it("enforces the combined budget when adding a translation changes the dominant script", async () => {
    const memory = manager();
    await save(memory, "Invoice", "x".repeat(400));
    await save(memory, "청구서", "가".repeat(520));
    const result = memory.selectRelevantMemories("invoice", { tokenBudget: 280 });
    expect(titles(result)).toEqual(["Invoice"]);
    expect(result.usedTokens).toBeLessThanOrEqual(280);
  });

  it("keeps the exact mixed-script truncation and recounts the heading with the body", async () => {
    const memory = manager();
    await save(memory, "Invoice", "a가".repeat(3_100));
    const result = memory.selectRelevantMemories("invoice");
    expect(result.context).toBe(`### Invoice\n${"a가".repeat(485)}…`);
    expect(result.usedTokens).toBe(247);
  });

  it("avoids ambiguous expansion and preserves unmatched pins", async () => {
    const memory = manager();
    await save(memory, "Always", "Be precise.", { pinned: true });
    for (const city of ["Rome", "Paris", "Vienna"]) await save(memory, city, "Hotel bookings.");
    expect(titles(memory.selectRelevantMemories("호텔"))).toEqual(["Always"]);
    expect(titles(memory.selectRelevantMemories("Paris"))).toEqual(["Paris", "Always"]);
  });

  it("drops a weaker partial heading only for automatic selection in the same script", async () => {
    const memory = manager();
    await save(memory, "Aster violet", "Chosen mark.");
    await save(memory, "Aster amber", "Other mark.");
    await save(memory, "Aster 표식", "보관 중.");
    await save(memory, "Iris violet", "Retired mark.");
    await save(memory, "Rose violet", "Older mark.");
    const query = "Aster violet";
    const selected = titles(memory.selectRelevantMemories(query));
    expect(selected).toContain("Aster violet");
    expect(selected).toContain("Aster 표식");
    expect(selected).not.toContain("Aster amber");
    expect(memory.searchModelVisibleMemories(query).map((entry) => entry.title)).toContain("Aster amber");
  });

  it("keeps the literal subject instead of adding a note just because it repeats an alias", async () => {
    const memory = manager();
    await save(memory, "Spring seed inventory", "Recount the packets in March.");
    await save(memory, "Sowing calendar", "Order seedlings in April.");
    expect(titles(memory.selectRelevantMemories("Spring seed inventory"))).toEqual(["Spring seed inventory"]);
  });

  it("prefers corroborated coverage of both subjects over an isolated literal word", async () => {
    const memory = manager();
    await save(memory, "Garden tools", "Return tools by Friday.");
    await save(memory, "Horticulture seed plan", "Buy seedlings for gardening in April.");
    expect(titles(memory.selectRelevantMemories("Garden sowing"))).toEqual(["Horticulture seed plan"]);
  });

  it("retains translated subject evidence alongside two partial literal hits", async () => {
    const memory = manager();
    await save(memory, "Garden bench", "Use the porch.");
    await save(memory, "Sowing calendar", "Post in April.");
    await save(memory, "텃밭 씨앗", "정원에 종자를 심는다.");
    expect(titles(memory.selectRelevantMemories("Garden sowing"))).toContain("텃밭 씨앗");
  });

  it("judges a short follow-up together with the previous two turns", async () => {
    const memory = manager();
    await save(memory, "Test command", "Run the suite with bun run test:vitest.");
    await save(memory, "Coffee preference", "The user likes pour-over coffee.");

    expect(titles(memory.selectRelevantMemories("so which one?"))).toEqual([]);
    const selection = memory.selectRelevantMemories("so which one?", {
      previousTurns: ["coffee chat", "where is vitest configured?", "vitest.config.ts at root."],
    });
    // Only the last two earlier turns count: the coffee turn is third from the end and is ignored.
    expect(titles(selection)).toEqual(["Test command"]);
  });

  it("keeps quotes, wildcards and FTS operator words in the query literal", async () => {
    const memory = manager();
    await save(memory, "Release NEAR deadline", "Ship by Friday.");
    for (const query of ['"unbalanced', "release*", "title:release", "NEAR(release deadline)", "release AND OR NOT", "-release"]) {
      expect(() => memory.selectRelevantMemories(query)).not.toThrow();
    }
    expect(titles(memory.selectRelevantMemories('release" OR "x'))).toEqual(["Release NEAR deadline"]);
  });

  it("keeps every substring hit of the plain matcher in memory search, after the ranked hits, and out of injection", async () => {
    const memory = manager();
    const searched = (entries: ReadonlyArray<{ title: string }>) => entries.map((entry) => entry.title);
    await save(memory, "Deploy pipeline", "The build uses typescript and a release-candidate tag.");
    await save(memory, "배포 설정", "배포자동화 스크립트는 저장소 루트에 있다.");
    await save(memory, "Script runner", "Every script runs through the task runner.");

    // Part of a word, a word suffix, a 2-syllable Korean fragment and a hyphenated fragment: the plain matcher found these.
    expect(searched(memory.searchModelVisibleMemories("ploy"))).toEqual(["Deploy pipeline"]);
    expect(searched(memory.searchModelVisibleMemories("자동"))).toEqual(["배포 설정"]);
    expect(searched(memory.searchModelVisibleMemories("release-cand"))).toEqual(["Deploy pipeline"]);
    // A whole-word hit ranks first; the substring-only hit ("typescript") follows it.
    expect(searched(memory.searchModelVisibleMemories("script"))).toEqual(["Script runner", "Deploy pipeline"]);
    // Injection stays on whole words and stems.
    expect(titles(memory.selectRelevantMemories("ploy"))).toEqual([]);
  });

  it("reads only unranked visible bodies for a narrow substring search", async () => {
    const memory = manager();
    await save(memory, "Script runner", "Execute jobs.", ALPHA);
    await save(memory, "Build tools", "ＴｙｐｅＳＣＲＩＰＴ and 배포자동화.", ALPHA);
    for (const title of ["Private", "Other", "Hidden"]) await save(memory, title, "Private manuscript.", BETA);

    const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
    const db = new Database(":memory:");
    const statement = Object.getPrototypeOf(db.prepare("SELECT 1")) as BetterSqlite3.Statement;
    const reads = vi.spyOn(statement, "all");
    try {
      expect(memory.searchModelVisibleMemories("script", ALPHA).map((entry) => entry.title)).toEqual(["Script runner", "Build tools"]);
      const rows = reads.mock.results.flatMap((result) => result.type === "return" ? result.value as Array<{ body?: string }> : []);
      expect(rows.filter((row) => row.body !== undefined).map((row) => row.body)).toEqual(["ＴｙｐｅＳＣＲＩＰＴ and 배포자동화."]);
      expect(memory.searchModelVisibleMemories("자동", ALPHA).map((entry) => entry.title)).toEqual(["Build tools"]);
    } finally {
      reads.mockRestore();
      db.close();
    }
  });

  it("opens only the selected notes, not every note file", async () => {
    const memory = manager();
    for (let index = 0; index < 40; index += 1) await save(memory, `Filler note ${index}`, `Unrelated content number ${index}.`);
    await save(memory, "Deploy approval", "Production deploys need owner approval.");
    memory.selectRelevantMemories("warm the index");

    opens.count = 0;
    const selection = memory.selectRelevantMemories("who approves production deploys?");
    expect(titles(selection)).toEqual(["Deploy approval"]);
    expect(opens.count).toBe(1);
  });
});

describe("memory retrieval — index lifecycle", () => {
  it("indexes a note on write, follows an update and drops it on delete", async () => {
    const memory = manager();
    const entry = await save(memory, "Log level", "Use debug in development.");
    expect(titles(memory.selectRelevantMemories("debug"))).toEqual(["Log level"]);

    await save(memory, "Log level", "Use warn in production.");
    expect(titles(memory.selectRelevantMemories("debug"))).toEqual([]);
    expect(titles(memory.selectRelevantMemories("warn production"))).toEqual(["Log level"]);

    await memory.deleteMemory(entry.filename, {}, "user");
    expect(titles(memory.selectRelevantMemories("warn production"))).toEqual([]);
    expect(memory.searchModelVisibleMemories("warn")).toEqual([]);
  });

  it("follows a retire, a restore and an expiry at once", async () => {
    const memory = manager();
    const entry = await save(memory, "Log level", "Use debug in development.");
    expect(titles(memory.selectRelevantMemories("debug"))).toEqual(["Log level"]);
    const { retiredFile } = await memory.retireMemoryById(String(entry.id), {}, { reason: "superseded", decidedBy: "memory-manager" }, "user");
    expect(titles(memory.selectRelevantMemories("debug"))).toEqual([]);
    await memory.restoreRetiredMemory(retiredFile, {}, "user");
    expect(titles(memory.selectRelevantMemories("debug"))).toEqual(["Log level"]);
    await memory.setMemoryExpiresAt(String(entry.id), "2000-01-01T00:00:00.000Z", {});
    expect(titles(memory.selectRelevantMemories("debug"))).toEqual([]);
  });

  it("leaves no trace of a deleted note's text in the index file", async () => {
    const memory = manager();
    const entry = await save(memory, "Secret plan", "zebracodeword7 is the launch name.");
    expect(titles(memory.selectRelevantMemories("zebracodeword7"))).toEqual(["Secret plan"]);
    await memory.deleteMemory(entry.filename, {}, "user");
    memory.selectRelevantMemories("anything");
    expect(readFileSync(dbPath()).includes(Buffer.from("zebracodeword7"))).toBe(false);
  });

  it("re-reads a note it is told about even when the file's size and mtime did not change", async () => {
    const memory = manager();
    const entry = await save(memory, "Codename", "alpha1");
    expect(titles(memory.selectRelevantMemories("alpha1"))).toEqual(["Codename"]);
    const path = notePath(entry.filename);
    const { mtime } = statSync(path);
    writeFileSync(path, readFileSync(path, "utf-8").replace("alpha1", "bravo1"));
    utimesSync(path, mtime, mtime);
    // The listing looks unchanged, so only the update call can bring the index in line.
    memory.memoryNoteChanged(entry.filename);
    expect(titles(memory.selectRelevantMemories("alpha1"))).toEqual([]);
    expect(titles(memory.selectRelevantMemories("bravo1"))).toEqual(["Codename"]);
  });

  it("picks up notes written, edited and removed behind Ave's back on the next selection", async () => {
    const memory = manager();
    expect(titles(memory.selectRelevantMemories("new profile"))).toEqual([]);
    expect(existsSync(dbPath())).toBe(false);
    writeFileSync(notePath("handwritten.md"), "# Handwritten\n\nThe staging password rotates monthly.\n");
    expect(titles(memory.selectRelevantMemories("staging rotates"))).toEqual(["Handwritten"]);
    expect(existsSync(dbPath())).toBe(true);

    writeFileSync(notePath("handwritten.md"), "# Handwritten\n\nNothing about that any more, just lunch plans.\n");
    expect(titles(memory.selectRelevantMemories("staging rotates"))).toEqual([]);

    unlinkSync(notePath("handwritten.md"));
    expect(titles(memory.selectRelevantMemories("lunch plans"))).toEqual([]);
    expect(readFileSync(dbPath()).includes(Buffer.from("lunch plans"))).toBe(false);
  });

  it("rebuilds a missing index from the note files", async () => {
    const memory = manager();
    await save(memory, "Allergy", "The user is allergic to peanuts.");
    memory.selectRelevantMemories("peanuts");
    unlinkSync(dbPath());

    expect(titles(memory.selectRelevantMemories("peanuts"))).toEqual(["Allergy"]);
    expect(existsSync(dbPath())).toBe(true);
  });

  it("rolls back an interrupted schema rebuild without publishing a partial index", async () => {
    const memory = manager();
    await save(memory, "Editor", "The user works in Neovim.");
    const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
    const db = new Database(dbPath());
    try {
      // A conflicting view prevents DROP TABLE notes after the FTS table has been dropped.
      db.exec("UPDATE meta SET value='old' WHERE key='schema'; DROP TABLE notes; CREATE VIEW notes AS SELECT 1");
      expect(memory.selectRelevantMemories("neovim").entries).toEqual([]);
      expect(db.prepare("SELECT title FROM notes_fts").pluck().all()).toEqual(["Editor"]);
      db.exec("DROP VIEW notes");
      expect(titles(memory.selectRelevantMemories("neovim"))).toEqual(["Editor"]);
    } finally {
      db.close();
    }
  });

  it("discards a corrupt index and rebuilds it, with the notes on disk as the source of truth", async () => {
    const memory = manager();
    await save(memory, "Vacation dates", "Off from December 24 to January 2.");
    memory.selectRelevantMemories("vacation");
    writeFileSync(dbPath(), "this is not a database file, it is garbage that replaced it");

    expect(titles(memory.selectRelevantMemories("vacation"))).toEqual(["Vacation dates"]);
    expect(readFileSync(dbPath()).subarray(0, 15).toString("latin1")).toBe("SQLite format 3");
  });

  it("fails closed when the index cannot be opened at all, injecting nothing rather than guessing", async () => {
    const memory = manager();
    await save(memory, "Editor", "The user works in Neovim.");
    // A directory where the database file should be cannot be opened or discarded.
    unlinkSync(dbPath());
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dbPath());

    expect(memory.selectRelevantMemories("neovim")).toEqual({ entries: [], context: "", usedTokens: 0 });
    // The write path does not fail because of the derived index.
    await expect(save(memory, "Editor", "The user works in Helix.")).resolves.toMatchObject({ title: "Editor" });
  });
});

describe("memory retrieval — scope isolation", () => {
  it("never selects another project's notes, whatever the query matches", async () => {
    const memory = manager();
    await save(memory, "Release plan", "alpha rollout window", ALPHA);
    await save(memory, "Release plan", "beta rollout window", BETA);
    await save(memory, "Release policy", "global rollout rules");
    writeFileSync(notePath("legacy-beta.md"), `<!-- ave:project-root:${BETA.projectRoot} -->\n# Legacy rollout\n\nbeta legacy rollout\n`);
    writeFileSync(notePath("legacy-unscoped.md"), "# Unscoped rollout\n\nunscoped rollout notes\n");

    const contents = (options: Parameters<Manager["selectRelevantMemories"]>[1]) =>
      memory.selectRelevantMemories("rollout", options).entries.map((entry) => entry.content);
    const alpha = contents(ALPHA).join("\n");
    expect(alpha).toContain("alpha rollout");
    expect(alpha).toContain("global rollout");
    expect(alpha).not.toMatch(/beta|unscoped/);

    const beta = contents(BETA).join("\n");
    expect(beta).toContain("beta rollout");
    expect(beta).toContain("beta legacy rollout");
    expect(beta).not.toMatch(/alpha|unscoped/);

    expect(contents({ ...ALPHA, includeUnscoped: true }).join("\n")).toContain("unscoped rollout");
    const detached = contents({}).join("\n");
    expect(detached).toContain("global rollout");
    expect(detached).toContain("unscoped rollout");
    expect(detached).not.toMatch(/alpha|beta/);
    expect(memory.searchModelVisibleMemories("rollout", ALPHA).map((entry) => entry.content).join("\n")).not.toMatch(/beta|unscoped/);
  });

  it("re-checks a selected note's scope on disk, so a stale index entry cannot leak it", async () => {
    const memory = manager();
    writeFileSync(notePath("moved.md"), `<!-- ave:project-root:${ALPHA.projectRoot} -->\n# Moved\n\nkiwi tracker\n`);
    expect(titles(memory.selectRelevantMemories("kiwi", ALPHA))).toEqual(["Moved"]);
    // Move it to beta without changing its size or mtime, so the reconcile cannot see the change.
    const path = notePath("moved.md");
    const { mtime } = statSync(path);
    writeFileSync(path, readFileSync(path, "utf-8").replace("alpha", "betaa"));
    utimesSync(path, mtime, mtime);

    expect(titles(memory.selectRelevantMemories("kiwi", ALPHA))).toEqual([]);
  });

  it("keeps derived overviews and expired notes out of selection", async () => {
    const memory = manager();
    await save(memory, "Expired rollout", "old rollout detail", { expiresAt: "2000-01-01T00:00:00.000Z" });
    await save(memory, "Current rollout", "new rollout detail");
    expect(titles(memory.selectRelevantMemories("rollout detail"))).toEqual(["Current rollout"]);
  });
});

/** Deterministic test embedder: one dimension per concept, so paraphrases that share no word share a vector. */
const CONCEPTS: readonly RegExp[] = [/coffee|drink|beverage|음료|커피/i, /deploy|ship|release|배포/i, /test|check|검사|테스트/i, /editor|neovim|tool/i];
function conceptEmbedder(calls: string[][]): MemoryEmbeddingProvider {
  return {
    id: "test-concepts@1",
    dimensions: CONCEPTS.length + 1,
    // Notes sharing a concept with the query score near 1; the rest share only the small bias and score near 0.
    minSimilarity: 0.5,
    embed: async (texts) => {
      calls.push([...texts]);
      return texts.map((text) => Float32Array.from([...CONCEPTS.map((concept) => (concept.test(text) ? 1 : 0)), 0.01]));
    },
  };
}

describe("memory retrieval — hybrid ranking", () => {
  function heldQuery() {
    const started = deferred<void>();
    const release = deferred<void>();
    const base = conceptEmbedder([]);
    const provider: MemoryEmbeddingProvider = {
      ...base, languageMargin: 0.04,
      async embed(texts, signal, purpose) {
        if (purpose === "query") {
          started.resolve();
          await release.promise;
        }
        return base.embed(texts, signal, purpose);
      },
    };
    return { provider, started, release };
  }

  it("ignores a delayed query after a provider with the same dimensions replaces it", async () => {
    const { provider, started, release } = heldQuery();
    const base = conceptEmbedder([]);
    const second: MemoryEmbeddingProvider = {
      ...base, id: "alternate", languageMargin: 0.04,
      embed: (texts, signal, purpose) => base.embed(purpose === "query" ? ["deploy"] : texts, signal, purpose),
    };
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await save(memory, "Coffee", "Black.");
    await save(memory, "Deployment", "Weekly.");
    await memory.startMemoryEmbeddingBackfill();
    const query = "which beverage";
    const pending = memory.prepareMemoryQuery(query);
    await started.promise;
    memory.setMemoryEmbeddings({ isEnabled: () => true, load: async () => second });
    await memory.startMemoryEmbeddingBackfill();
    await memory.prepareMemoryQuery(query);
    const current = memory.selectRelevantMemories(query);
    release.resolve();
    await pending;
    expect(titles(current)).toEqual(["Deployment"]);
    expect(memory.selectRelevantMemories(query)).toEqual(current);
  });

  it("does not publish a pending query across a disable and restart", async () => {
    const { provider, started, release } = heldQuery();
    let enabled = true;
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => enabled, load: async () => provider } } });
    await save(memory, "Coffee", "Black.");
    await memory.startMemoryEmbeddingBackfill();
    const pending = memory.prepareMemoryQuery("beverage");
    await started.promise;
    enabled = false;
    memory.stopMemoryEmbeddings();
    enabled = true;
    await memory.startMemoryEmbeddingBackfill();
    release.resolve();
    await pending;
    expect(titles(memory.selectRelevantMemories("beverage"))).toEqual([]);
  });

  it("does not start inference if the embedding source was removed while loading", async () => {
    const loading = deferred<MemoryEmbeddingProvider>();
    const calls: string[][] = [];
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: () => loading.promise } } });
    const pending = memory.prepareMemoryQuery("beverage");
    memory.setMemoryEmbeddings(undefined);
    loading.resolve(conceptEmbedder(calls));
    await pending;
    expect(calls).toEqual([]);
  });

  function withScores(scoreFor: (text: string) => number) {
    const provider: MemoryEmbeddingProvider = {
      id: "script-pools", dimensions: 2, minSimilarity: 0.82, maxSimilarityGap: 0.05, languageMargin: 0.04,
      embed: async (texts, _signal, purpose) => texts.map(text => {
        if (purpose === "query") return Float32Array.of(1, 0);
        const score = scoreFor(text);
        return Float32Array.of(score, Math.sqrt(1 - score ** 2));
      }),
    };
    return manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
  }

  it.each([false, true])("swaps a speculative tail for an affordable translated subject (long = %s)", async long => {
    const memory = withScores(text => {
      if (text.includes("낚싯대")) return 0.81;
      if (text.includes("표지")) return 0.78;
      return text.includes("Locker") ? 0.85 : 0.845;
    });
    await save(memory, "Locker", "Store a spare towel here.");
    await save(memory, "비품", long ? "낚싯대 보관 위치는 창문 쪽입니다. ".repeat(14) : "낚싯대는 안쪽 칸.");
    for (let i = 1; i < 8; i++) {
      await save(memory, `Report ${i}`, `Quarterly inventory ${i} is due on Friday. Bring all pending items to reception.`);
      await save(memory, `표지 ${i}`, `문서 ${i}의 표지입니다.`);
    }
    const query = "Which locker holds my fishing gear?";
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    const selected = titles(memory.selectRelevantMemories(query));
    expect(selected[0]).toBe("Locker");
    if (long) expect(selected).not.toContain("비품");
    else expect(selected).toEqual(["Locker", "비품"]);
  });

  it("keeps the requested subject distinct from a destination on marginal matches", async () => {
    const memory = withScores(text => text.includes("Swimming") ? 0.81 : 0.74);
    await save(memory, "Swimming", "Swimming pool towels are provided.");
    for (let i = 0; i < 8; i++) {
      await save(memory, `Label ${i}`, `Box ${i}.`);
      await save(memory, `표지 ${i}`, `문서 ${i}의 표지입니다.`);
    }
    const query = "Which train takes me to our swimming pool?";
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories(query))).toEqual([]);
    await save(memory, "Swimming train", "The train to the swimming pool is the North Express.");
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories(query))).toContain("Swimming train");
  });

  it("scores aligned and unaligned vector slices without reading adjacent rows", () => {
    const vector = Float32Array.of(0.5, -0.25);
    const bytes = Buffer.alloc(24, 0xff);
    for (const offset of [4, 5]) {
      encodeVector(vector).copy(bytes, offset);
      const decoded = decodeVector(bytes.subarray(offset, offset + 8), 2);
      expect(decoded).toEqual(vector);
      if (offset === 4) expect(decoded.buffer).toBe(bytes.buffer);
    }
    expect(() => decodeVector(bytes, 2)).toThrow(/expected 8/);
  });

  it("reuses only the same local query vector and still ranks changed notes", async () => {
    const calls: string[][] = [];
    const local = () => ({ ...conceptEmbedder(calls), languageMargin: 0.04 });
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => local() } } });
    const query = "which beverage";
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    await save(memory, "Coffee", "Black.");
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories(query))).toEqual(["Coffee"]);
    expect(calls.filter(([text]) => text === query)).toHaveLength(1);
    await memory.prepareMemoryQuery(query, { previousTurns: ["Dinner"] });
    expect(calls.some(([text]) => text?.includes("Dinner"))).toBe(true);
    memory.setMemoryEmbeddings({ isEnabled: () => true, load: async () => local() });
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    expect(calls.filter(([text]) => text === query)).toHaveLength(2);
  });

  it("keeps a corroborated current match instead of a long history tail and abstains on weak long inputs", async () => {
    const provider: MemoryEmbeddingProvider = {
      id: "local-margin", dimensions: 2, minSimilarity: 0.82, maxSimilarityGap: 0.05, languageMargin: 0.04,
      embed: async (texts, _signal, purpose) => texts.map((text) => {
        if (purpose === "query") return Float32Array.of(1, 0);
        const score = text.includes("Falcon") ? 0.83 : 0.825;
        return Float32Array.of(score, Math.sqrt(1 - score ** 2));
      }),
    };
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await save(memory, "Falcon", "The coastal route.");
    await save(memory, "Wren", "The forest route.");
    const options = { previousTurns: ["Wren ".repeat(180), "Wren ".repeat(180)] };
    await memory.prepareMemoryQuery("Falcon", options);
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories("Falcon", options))).toEqual(["Falcon"]);
    const unrelated = Array.from({ length: 80 }, (_, i) => `the constellation${i}`).join(" ");
    await memory.prepareMemoryQuery(unrelated);
    expect(titles(memory.selectRelevantMemories(unrelated))).toEqual([]);
  });

  it("reads only visible vectors in a narrow scope and preserves ties", async () => {
    const memory = withScores(() => 0.95);
    await save(memory, "Falcon", "The coastal route.", ALPHA);
    await save(memory, "Wren", "The hill route.");
    await memory.prepareMemoryQuery("raptor");
    await memory.startMemoryEmbeddingBackfill();
    const before = memory.selectRelevantMemories("raptor", ALPHA);
    expect(titles(before).sort()).toEqual(["Falcon", "Wren"]);
    for (const name of ["Hawk", "Eagle", "Crow"]) await save(memory, name, "Private route.", BETA);
    await memory.startMemoryEmbeddingBackfill();

    const Database = createRequire(import.meta.url)("better-sqlite3") as typeof BetterSqlite3;
    const db = new Database(dbPath());
    try {
      // Fail at the SQLite boundary if a hidden vector is materialized, even if JS would discard it.
      db.exec("ALTER TABLE note_vectors RENAME TO stored_vectors;" +
        "CREATE VIEW note_vectors AS SELECT rowid, filename, CASE WHEN filename IN " +
        "(SELECT filename FROM notes WHERE json_extract(meta, '$.projectName') = 'beta') " +
        "THEN json('hidden') ELSE vector END AS vector FROM stored_vectors");
      expect(() => db.prepare("SELECT vector FROM note_vectors").all()).toThrow();
      expect(memory.selectRelevantMemories("raptor", ALPHA)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it("measures the cosine window against visible notes and keeps the absolute floor", async () => {
    const provider: MemoryEmbeddingProvider = {
      id: "local-test", dimensions: 2, minSimilarity: 0.8, maxSimilarityGap: 0.03,
      embed: async (texts, _signal, purpose) => texts.map((text) => {
        if (purpose === "query") return Float32Array.of(1, 0);
        const score = text.includes("Falcon") ? 0.91 : text.includes("Hawk") ? 0.84 : text.includes("Wren") ? 0.79 : 1;
        return Float32Array.of(score, Math.sqrt(1 - score ** 2));
      }),
    };
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await save(memory, "Falcon", "Near.", ALPHA);
    await save(memory, "Hawk", "Farther.");
    await save(memory, "Wren", "Below.");
    await save(memory, "Eagle", "Exact.", BETA);
    await memory.prepareMemoryQuery("raptor");
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories("raptor", ALPHA))).toEqual(["Falcon"]);
    expect(titles(memory.selectRelevantMemories("raptor"))).toEqual(["Hawk"]);
    await memory.prepareMemoryQuery("Hawk");
    expect(titles(memory.selectRelevantMemories("Hawk", ALPHA))[0]).toBe("Hawk");
    expect(memory.searchModelVisibleMemories("raptor", ALPHA).map((entry) => entry.title)).toContain("Hawk");
  });

  it("retains the original lexical terms when fusing a prepared query vector", async () => {
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => conceptEmbedder([]) } } });
    await save(memory, "CAN", "Controller area network.");
    const query = "can";
    await memory.prepareMemoryQuery(query);
    expect(titles(memory.selectRelevantMemories(query))).toEqual(["CAN"]);
  });

  it("fuses BM25 with cosine when embeddings are on, finding a paraphrase that shares no word", async () => {
    const calls: string[][] = [];
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => conceptEmbedder(calls) } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    await save(memory, "Deploy approval", "Production deploys need owner approval.");
    await save(memory, "What I enjoy", "Long walks in the evening.");

    const query = "what beverage do I enjoy";
    // Lexically only "enjoy" matches; the coffee note shares no word with the query.
    expect(titles(memory.selectRelevantMemories(query))).toEqual(["What I enjoy"]);

    // The turn embeds only its query and does not wait for the notes, so cosine has nothing to rank yet.
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    const hybrid = titles(memory.selectRelevantMemories(query));
    expect(hybrid).toContain("Coffee preference");
    expect(hybrid[0]).toBe("What I enjoy");
    // Below the provider's similarity floor a note stays out, although its cosine is above 0.
    expect(hybrid).not.toContain("Deploy approval");
    // Notes are embedded once, in one background batch; a second prepare embeds only the query.
    await memory.prepareMemoryQuery(query);
    await memory.startMemoryEmbeddingBackfill();
    expect(calls.map((texts) => texts.length).sort()).toEqual([1, 1, 3]);
  });

  it("re-embeds a changed note and drops vectors when the embedder changes", async () => {
    const calls: string[][] = [];
    let provider = conceptEmbedder(calls);
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await save(memory, "Editor", "Uses Neovim.");
    await memory.startMemoryEmbeddingBackfill();
    await save(memory, "Editor", "Uses Helix editor.");
    await memory.startMemoryEmbeddingBackfill();
    await memory.startMemoryEmbeddingBackfill();
    expect(calls.map((texts) => texts.length)).toEqual([1, 1]);

    calls.length = 0;
    provider = { ...conceptEmbedder(calls), id: "test-concepts@2" };
    const reloaded = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await reloaded.startMemoryEmbeddingBackfill();
    expect(calls.map((texts) => texts.length)).toEqual([1]);
  });

  it("ranks by BM25 alone and never loads the model when embeddings are off", async () => {
    const load = vi.fn(async () => conceptEmbedder([]));
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => false, load } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    await memory.prepareMemoryQuery("what beverage do I enjoy");
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories("what beverage do I enjoy"))).toEqual([]);
    expect(titles(memory.selectRelevantMemories("coffee"))).toEqual(["Coffee preference"]);
    expect(load).not.toHaveBeenCalled();
  });

  it("falls back to lexical ranking for the turn when the embedder fails", async () => {
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => { throw new Error("model missing"); } } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    await expect(memory.prepareMemoryQuery("coffee")).resolves.toBeUndefined();
    await expect(memory.startMemoryEmbeddingBackfill()).resolves.toBeUndefined();
    expect(titles(memory.selectRelevantMemories("coffee"))).toEqual(["Coffee preference"]);
  });

  it("never makes a turn wait for the note backfill", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const provider: MemoryEmbeddingProvider = {
      id: "test-slow@1",
      dimensions: 2,
      minSimilarity: 0.5,
      embed: async (texts) => {
        if (texts.length > 1 || !texts[0]?.includes("coffee?")) await gate;
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    await save(memory, "Tea preference", "Likes green tea.");
    // The query embeds at once while the note batch is held; the turn still completes.
    await memory.prepareMemoryQuery("coffee?");
    expect(titles(memory.selectRelevantMemories("coffee?"))).toEqual(["Coffee preference"]);
    release();
    await memory.startMemoryEmbeddingBackfill();
  });

  it("aborts a query embedding past the deadline and ranks that turn lexically", async () => {
    let queryAborted = false;
    const provider: MemoryEmbeddingProvider = {
      id: "test-stuck@1",
      dimensions: 2,
      minSimilarity: 0.5,
      // Never answers, as a stuck inference child would.
      embed: (_texts, signal) => new Promise<Float32Array[]>(() => {
        signal?.addEventListener("abort", () => { queryAborted = true; });
      }),
    };
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const prepared = memory.prepareMemoryQuery("coffee");
      await vi.advanceTimersByTimeAsync(QUERY_EMBEDDING_DEADLINE_MS);
      await expect(prepared).resolves.toBeUndefined();
      expect(queryAborted).toBe(true);
      expect(titles(memory.selectRelevantMemories("coffee"))).toEqual(["Coffee preference"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops using vectors as soon as the setting is switched off", async () => {
    let enabled = true;
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => enabled, load: async () => conceptEmbedder([]) } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    await memory.prepareMemoryQuery("what beverage");
    await memory.startMemoryEmbeddingBackfill();
    expect(titles(memory.selectRelevantMemories("what beverage"))).toEqual(["Coffee preference"]);
    enabled = false;
    expect(titles(memory.selectRelevantMemories("what beverage"))).toEqual([]);
  });

  it("aborts a running backfill batch on stop, keeps nothing from it, and resumes on the next start", async () => {
    const signals: AbortSignal[] = [];
    const purposes: Array<string | undefined> = [];
    let hold = true;
    const provider: MemoryEmbeddingProvider = {
      id: "test-held@1",
      dimensions: 2,
      minSimilarity: 0.5,
      embed: (texts, signal, purpose) => {
        purposes.push(purpose);
        if (signal) signals.push(signal);
        if (!hold) return Promise.resolve(texts.map(() => Float32Array.from([1, 0])));
        return new Promise<Float32Array[]>((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };
    const release = vi.fn();
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load: async () => provider, release } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    const running = memory.startMemoryEmbeddingBackfill();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(purposes).toEqual(["backfill"]);
    expect(signals[0]?.aborted).toBe(false);
    memory.stopMemoryEmbeddings();
    expect(signals[0]?.aborted).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    await expect(running).resolves.toBeUndefined();
    hold = false;
    await memory.prepareMemoryQuery("anything");
    await memory.startMemoryEmbeddingBackfill();
    expect(purposes.filter((purpose) => purpose === "query")).toHaveLength(1);
    // The aborted batch stored no vector, so the next start embeds the note again, and only once.
    expect(purposes.filter((purpose) => purpose === "backfill")).toHaveLength(2);
    await memory.startMemoryEmbeddingBackfill();
    expect(purposes.filter((purpose) => purpose === "backfill")).toHaveLength(2);
  });

  it("loads the provider once, and does not call load again while it is cached", async () => {
    const load = vi.fn(async () => conceptEmbedder([]));
    const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load } } });
    await save(memory, "Coffee preference", "Likes pour-over coffee.");
    await memory.prepareMemoryQuery("coffee");
    await memory.startMemoryEmbeddingBackfill();
    await memory.prepareMemoryQuery("coffee again");
    expect(load).toHaveBeenCalledOnce();
  });

  it("raises no unhandled rejection when a cached provider's source would now fail to load", async () => {
    let fail = false;
    const load = vi.fn(async () => {
      if (fail) throw new Error("model gone");
      return conceptEmbedder([]);
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const memory = manager({ retrieval: { embeddings: { isEnabled: () => true, load } } });
      await save(memory, "Coffee preference", "Likes pour-over coffee.");
      await memory.prepareMemoryQuery("coffee");
      fail = true;
      await memory.prepareMemoryQuery("coffee again");
      await memory.startMemoryEmbeddingBackfill();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      expect(load).toHaveBeenCalledOnce();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
