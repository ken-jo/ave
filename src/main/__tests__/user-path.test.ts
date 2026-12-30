import { describe, expect, it } from "vitest";
import {
  addAveToUserPath,
  AVE_USER_PATH_ENTRY,
  applyUserPathChange,
  planUserPathAdd,
  planUserPathRemove,
  removeAveFromUserPath,
  USER_PATH_MAX_LENGTH,
  type UserPathRecordFile,
  type UserPathStore,
  type UserPathValue,
} from "../user-path.js";

const LOCAL = "C:\\Users\\alice\\AppData\\Local";
const expand = (value: string) => value.replace(/%LOCALAPPDATA%/giu, LOCAL);
const EXPANDED = `${LOCAL}\\Ave\\bin`;

function fakeStore(initial: UserPathValue | Error) {
  const writes: { value: string; type: string }[] = [];
  let broadcasts = 0;
  const store: UserPathStore = {
    read: () => {
      if (initial instanceof Error) throw initial;
      return initial;
    },
    write: (value, type) => {
      writes.push({ value, type });
    },
    remove: () => {
      writes.push({ value: "<deleted>", type: "" });
    },
    broadcast: () => {
      broadcasts += 1;
      return true;
    },
  };
  return { store, writes, broadcasts: () => broadcasts };
}

/** A stateful PATH and install record, so Add and Remove can be run in sequence. */
function machine(initial: UserPathValue) {
  let current = initial;
  let record: string | null = null;
  const written: UserPathValue[] = [];
  const store: UserPathStore = {
    read: () => current,
    write: (value, type) => {
      current = { value, type };
      written.push(current);
    },
    remove: () => {
      current = { value: null };
      written.push(current);
    },
    broadcast: () => true,
  };
  const records: UserPathRecordFile = {
    readText: () => record,
    writeText: (text) => {
      record = text;
    },
    remove: () => {
      record = null;
    },
  };
  return {
    store,
    records,
    current: () => current,
    record: () => record,
    set: (next: UserPathValue) => {
      current = next;
    },
    // Ave never writes an empty element: no doubled separator and no leading one.
    noEmptyElement: () => written.every((value) => value.value === null || !/;;|^;/u.test(value.value)),
  };
}

describe("planUserPathAdd", () => {
  it("appends the unexpanded entry once and keeps REG_EXPAND_SZ", () => {
    expect(planUserPathAdd({ value: "%USERPROFILE%\\bin;C:\\tools", type: "REG_EXPAND_SZ" }, expand))
      .toEqual({ kind: "write", value: `%USERPROFILE%\\bin;C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_EXPAND_SZ" });
  });

  it("creates a missing or empty value as REG_EXPAND_SZ", () => {
    expect(planUserPathAdd({ value: null }, expand)).toEqual({ kind: "write", value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" });
    expect(planUserPathAdd({ value: "", type: "REG_SZ" }, expand)).toEqual({ kind: "write", value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" });
    expect(planUserPathAdd({ value: "C:\\tools;", type: "REG_SZ" }, expand))
      .toEqual({ kind: "write", value: `C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_EXPAND_SZ" });
  });

  it("keeps a REG_SZ value that holds a literal percent sign and adds the expanded entry", () => {
    expect(planUserPathAdd({ value: "C:\\100%\\bin", type: "REG_SZ" }, expand))
      .toEqual({ kind: "write", value: `C:\\100%\\bin;${EXPANDED}`, type: "REG_SZ" });
  });

  it.each([
    AVE_USER_PATH_ENTRY,
    "%localappdata%\\ave\\bin\\",
    ` ${EXPANDED.toUpperCase()}/ `,
  ])("is idempotent when %j is already present", (present) => {
    expect(planUserPathAdd({ value: `C:\\tools;${present}`, type: "REG_EXPAND_SZ" }, expand)).toEqual({ kind: "unchanged" });
  });

  it("refuses rather than truncating past the PATH length limit", () => {
    const long = "C:\\".padEnd(USER_PATH_MAX_LENGTH - 5, "x");
    expect(planUserPathAdd({ value: long, type: "REG_EXPAND_SZ" }, expand)).toEqual({ kind: "refused", reason: "too-long" });
  });
});

describe("planUserPathRemove", () => {
  it("removes only Ave's entry and leaves every other byte in place", () => {
    const value = `%USERPROFILE%\\bin;;C:\\Ave\\bin;${AVE_USER_PATH_ENTRY};C:\\tools\\`;
    expect(planUserPathRemove({ value, type: "REG_EXPAND_SZ" }, expand))
      .toEqual({ kind: "write", value: "%USERPROFILE%\\bin;;C:\\Ave\\bin;C:\\tools\\", type: "REG_EXPAND_SZ" });
  });

  it("removes the expanded entry Ave wrote into a REG_SZ value and keeps the type", () => {
    expect(planUserPathRemove({ value: `C:\\100%\\bin;${EXPANDED.toUpperCase()}`, type: "REG_SZ" }, expand))
      .toEqual({ kind: "write", value: "C:\\100%\\bin", type: "REG_SZ" });
  });

  it("leaves a user's own expanded or equivalent entry in place", () => {
    const user = `C:\\tools;${EXPANDED};%LOCALAPPDATA%\\Ave\\bin\\; ${AVE_USER_PATH_ENTRY}`;
    expect(planUserPathRemove({ value: `${user};${AVE_USER_PATH_ENTRY.toLowerCase()}`, type: "REG_EXPAND_SZ" }, expand))
      .toEqual({ kind: "write", value: user, type: "REG_EXPAND_SZ" });
    expect(planUserPathRemove({ value: user, type: "REG_EXPAND_SZ" }, expand)).toEqual({ kind: "unchanged" });
  });

  it("does nothing when the entry is absent or the value is missing", () => {
    expect(planUserPathRemove({ value: "C:\\tools", type: "REG_EXPAND_SZ" }, expand)).toEqual({ kind: "unchanged" });
    expect(planUserPathRemove({ value: null }, expand)).toEqual({ kind: "unchanged" });
  });
});

describe("applyUserPathChange", () => {
  it("writes, then broadcasts", () => {
    const fake = fakeStore({ value: "C:\\tools", type: "REG_EXPAND_SZ" });
    expect(applyUserPathChange(fake.store, planUserPathAdd, expand)).toEqual({ ok: true, changed: true, broadcast: true });
    expect(fake.writes).toEqual([{ value: `C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_EXPAND_SZ" }]);
    expect(fake.broadcasts()).toBe(1);
  });

  it("never writes after a failed read", () => {
    const fake = fakeStore(new Error("access denied"));
    expect(applyUserPathChange(fake.store, planUserPathAdd, expand)).toEqual({ ok: false, error: "read-failed" });
    expect(applyUserPathChange(fake.store, planUserPathRemove, expand)).toEqual({ ok: false, error: "read-failed" });
    expect(fake.writes).toEqual([]);
    expect(fake.broadcasts()).toBe(0);
  });

  it("neither writes nor broadcasts when nothing changes or the result is refused", () => {
    const present = fakeStore({ value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" });
    expect(applyUserPathChange(present.store, planUserPathAdd, expand)).toEqual({ ok: true, changed: false, broadcast: false });
    const full = fakeStore({ value: "C:\\".padEnd(USER_PATH_MAX_LENGTH, "x"), type: "REG_EXPAND_SZ" });
    expect(applyUserPathChange(full.store, planUserPathAdd, expand)).toEqual({ ok: false, error: "too-long" });
    expect([...present.writes, ...full.writes]).toEqual([]);
    expect(present.broadcasts() + full.broadcasts()).toBe(0);
  });

  it("reports a failed write and a failed broadcast", () => {
    const failing = fakeStore({ value: "C:\\tools", type: "REG_EXPAND_SZ" });
    failing.store.write = () => {
      throw new Error("denied");
    };
    expect(applyUserPathChange(failing.store, planUserPathAdd, expand)).toEqual({ ok: false, error: "write-failed" });
    const silent = fakeStore({ value: "C:\\tools", type: "REG_EXPAND_SZ" });
    silent.store.broadcast = () => false;
    expect(applyUserPathChange(silent.store, planUserPathAdd, expand)).toEqual({ ok: true, changed: true, broadcast: false });
  });
});

describe("Remove undoes Add", () => {
  const add = (m: ReturnType<typeof machine>) => addAveToUserPath(m.store, expand, m.records);
  const remove = (m: ReturnType<typeof machine>) => removeAveFromUserPath(m.store, expand, m.records);

  it.each<[string, UserPathValue]>([
    ["a trailing separator", { value: "C:\\tools;", type: "REG_EXPAND_SZ" }],
    ["no trailing separator", { value: "%USERPROFILE%\\bin;C:\\tools", type: "REG_EXPAND_SZ" }],
    ["a REG_SZ value Add turned into REG_EXPAND_SZ", { value: "C:\\tools;", type: "REG_SZ" }],
    ["an empty value", { value: "", type: "REG_SZ" }],
    ["a missing value", { value: null }],
    ["a REG_SZ value with a literal percent sign", { value: "C:\\100%\\bin;", type: "REG_SZ" }],
  ])("restores %s byte for byte", async (_name, initial) => {
    const m = machine(initial);
    expect(await add(m)).toMatchObject({ ok: true, changed: true });
    expect(m.record()).not.toBeNull();
    expect(remove(m)).toMatchObject({ ok: true, changed: true });
    expect(m.current()).toEqual(initial);
    expect(m.record()).toBeNull();
    expect(m.noEmptyElement()).toBe(true);
  });

  const failing = () => {
    throw new Error("locked");
  };

  it("clears an old record when Add finds the entry already present", async () => {
    const m = machine({ value: null });
    await add(m);
    expect(await add(m)).toEqual({ ok: true, changed: false, broadcast: false });
    expect(JSON.parse(m.record() ?? "null")).toBeNull();
    remove(m);
    expect(m.current()).toEqual({ value: "", type: "REG_EXPAND_SZ" });
  });

  it("writes no PATH when it cannot clear an old record", async () => {
    const m = machine({ value: "A;", type: "REG_EXPAND_SZ" });
    await add(m);
    m.records.remove = failing;
    remove(m);
    m.set({ value: "X", type: "REG_EXPAND_SZ" });
    m.records.writeText = failing;
    expect(await add(m)).toEqual({ ok: false, error: "path-record-failed" });
    expect(m.current()).toEqual({ value: "X", type: "REG_EXPAND_SZ" });
  });

  it("never restores from a record this Add did not write", async () => {
    const m = machine({ value: "A;", type: "REG_EXPAND_SZ" });
    await add(m);
    const removeRecord = m.records.remove;
    m.records.remove = failing;
    remove(m);
    expect(m.record()).not.toBeNull();
    m.records.remove = removeRecord;
    m.set({ value: "X", type: "REG_EXPAND_SZ" });
    await add(m);
    remove(m);
    expect(m.current()).toEqual({ value: "X", type: "REG_EXPAND_SZ" });
    // The new record fails to write after the old one was cleared: Remove takes out the exact entry.
    const writeRecord = m.records.writeText;
    let writes = 0;
    m.records.writeText = (text) => {
      writes += 1;
      if (writes > 1) failing();
      writeRecord(text);
    };
    await add(m);
    remove(m);
    expect(m.current()).toEqual({ value: "X", type: "REG_EXPAND_SZ" });
    expect(m.noEmptyElement()).toBe(true);
  });

  it("never deletes a value that existed before this Add from a leftover record", async () => {
    const m = machine({ value: null });
    await add(m);
    const removeRecord = m.records.remove;
    m.records.remove = failing;
    remove(m);
    expect(m.record()).not.toBeNull();
    m.records.remove = removeRecord;
    m.set({ value: AVE_USER_PATH_ENTRY, type: "REG_EXPAND_SZ" });
    expect(await add(m)).toMatchObject({ ok: true, changed: false });
    remove(m);
    expect(m.current()).toEqual({ value: "", type: "REG_EXPAND_SZ" });
  });

  it("takes out only the exact entry without a record", async () => {
    const m = machine({ value: "C:\\tools;", type: "REG_EXPAND_SZ" });
    await add(m);
    m.records.remove();
    remove(m);
    expect(m.current()).toEqual({ value: "C:\\tools", type: "REG_EXPAND_SZ" });
    const bare = machine({ value: null });
    await add(bare);
    bare.records.writeText("not json");
    remove(bare);
    expect(bare.current()).toEqual({ value: "", type: "REG_EXPAND_SZ" });
  });

  it("ignores a stale record: a changed type or an entry that is no longer last", async () => {
    const retyped = machine({ value: "C:\\tools;", type: "REG_EXPAND_SZ" });
    await add(retyped);
    retyped.set({ value: `C:\\tools;${AVE_USER_PATH_ENTRY}`, type: "REG_SZ" });
    remove(retyped);
    expect(retyped.current()).toEqual({ value: "C:\\tools", type: "REG_SZ" });
    const moved = machine({ value: null });
    await add(moved);
    moved.set({ value: `${AVE_USER_PATH_ENTRY};C:\\x`, type: "REG_EXPAND_SZ" });
    remove(moved);
    expect(moved.current()).toEqual({ value: "C:\\x", type: "REG_EXPAND_SZ" });
    expect(retyped.noEmptyElement() && moved.noEmptyElement()).toBe(true);
  });

  it("keeps a user's entry added after Ave's and adds no separator", async () => {
    const m = machine({ value: "C:\\tools;", type: "REG_EXPAND_SZ" });
    await add(m);
    m.set({ value: `C:\\tools;${AVE_USER_PATH_ENTRY};C:\\x`, type: "REG_EXPAND_SZ" });
    remove(m);
    expect(m.current()).toEqual({ value: "C:\\tools;C:\\x", type: "REG_EXPAND_SZ" });
    expect(m.noEmptyElement()).toBe(true);
  });

  it("keeps the record when Remove fails", async () => {
    const m = machine({ value: "C:\\tools;", type: "REG_EXPAND_SZ" });
    await add(m);
    m.store.write = () => {
      throw new Error("denied");
    };
    expect(remove(m)).toEqual({ ok: false, error: "write-failed" });
    expect(m.record()).not.toBeNull();
  });
});

describe("the native user PATH binding", () => {
  it("is not imported by any test", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name) && /windows-user-path(?:\.js)?["']/u.test(readFileSync(path, "utf8"))) offenders.push(path);
      }
    };
    walk("src");
    walk("test");
    expect(offenders).toEqual([]);
  });
});
