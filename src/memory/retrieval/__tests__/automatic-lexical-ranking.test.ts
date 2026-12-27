import { mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { MemoryManager } from "../../memory-manager.js";

describe("automatic lexical memory ranking", () => {
  let dir: string;
  let memory: MemoryManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ave-lexical-"));
    memory = new MemoryManager({ aveDir: dir });
  });

  afterEach(async () => {
    memory.stopPersistentContextWatcher();
    memory.sessions.closeSearchIndex();
    await cleanupTmpDir(dir);
  });

  async function save(title: string, body: string, pinned = false) {
    const { entry } = await memory.saveMemory(title, body, { kind: "fact", source: "user", pinned }, "user");
    return entry;
  }

  function select(query: string) {
    return memory.selectRelevantMemories(query).entries.map((note) => note.title);
  }

  it("prefers a same-language heading over a body mention and a repeated translated topic", async () => {
    await save("Trekking", "Pack water.");
    await save("Weekend", "Try trekking.");
    await save("등산", "매주 산행을 한다.");

    // None of the three notes contains the literal query.
    expect(memory.searchModelVisibleMemories("hiking")).toEqual([]);
    expect(select("hiking")).toEqual(["Trekking"]);
  });

  it("breaks a tie between same-language headings with independent body evidence", async () => {
    await save("Biking", "Use the bicycle on weekends.");
    await save("Bicycle", "Keep the tires inflated.");

    expect(select("cycling")).toEqual(["Biking"]);
  });

  it("keeps competing literal results when a single broad topic already matches a lower title", async () => {
    await save("Quartz", "Quartz quartz quartz");
    await save("Pottery", "Store spare clay.");
    await save("Studio", "Wrap pottery carefully.");
    await save("Market", "Buy quartz locally.");

    const query = "quartz pottery";
    const literal = memory.searchModelVisibleMemories(query).map((note) => note.title);
    expect(literal.slice(0, 2)).toEqual(["Quartz", "Pottery"]);
    expect(literal).toHaveLength(4);
    expect(select(query)).toEqual(literal);
  });

  it("keeps a weaker Korean body hit when both notes share only one query term", async () => {
    await save("강변", "자갈 자갈 자갈");
    await save("화단", "자갈 흙 돌멩이");

    expect(select("자갈 모래")).toEqual(["강변", "화단"]);
  });

  it("preserves notes that contribute different query words in their bodies", async () => {
    await save("East", "quartz quartz quartz");
    await save("West", "basalt clay rock");
    expect(select("quartz basalt")).toContain("West");
  });

  it("prunes weak English body hits while retaining tied leaders and ranking a matching pin before fallback pins", async () => {
    await save("East", "quartz quartz quartz rock");
    await save("West", "quartz quartz quartz sand");
    await save("North", "quartz sand rock clay");
    const pin = await save("South", "quartz clay sand rock", true);
    await save("Island", "salt clay sand rock", true);
    // A dropped South would be appended after the newer Island by the unmatched-pin fallback.
    const earlier = new Date("2020-01-01T00:00:00Z");
    utimesSync(join(dir, "memories", pin.filename), earlier, earlier);

    const selected = select("quartz basalt");
    expect(selected.slice(0, 2).sort()).toEqual(["East", "West"]);
    expect(selected.slice(2)).toEqual(["South", "Island"]);
    expect(memory.searchModelVisibleMemories("quartz basalt").map((note) => note.title)).toContain("North");
    expect(select("quartz")).toContain("North");
  });
});
