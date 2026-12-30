import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { cleanupTmpDir, removeLinkOnly } from "../../__tests__/support/tmp-dir-teardown.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { getWindowsDesktopHomeSeal, requireAveHomeEffectSeal, runAveHomeAuthorityEffect, WindowsAveHomeDaclRefusedError } from "../ave-home.js";
import { guardAtomicWritePhase, withBoundAtomicWrite } from "../../lib/atomic-file.js";
import { bindAveHomeAuthority, bindAveHomeFiles } from "../ave-home-authority.js";
import { acquireWindowsHomeRoot } from "../windows-home-effect.js";
import { readWindowsDacls, windowsObjectKey } from "../windows-path-facts.js";

describe.runIf(process.platform === "win32")("Windows home effect admission", () => {
  let root: string;
  let fixture: ReturnType<typeof bootWindowsHomeDriftFixture>;
  let identity: string;
  let sid: string;

  useConfigurationOwner();
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-home-effect-")));
    const parent = join(root, "profile");
    mkdirSync(parent);
    requireAveHomeEffectSeal();
    fixture = bootWindowsHomeDriftFixture(parent);
    const [row] = readWindowsDacls([fixture.home], { access: "sid-only" });
    identity = windowsObjectKey(row);
    sid = row.currentUserSid;
    expect(getWindowsDesktopHomeSeal()).toEqual({ home: fixture.home, rootIdentity: identity });
  });
  afterEach(async () => {
    fixture?.close();
    await cleanupTmpDir(root);
  });

  function expectRefused(path: string, key = identity, user = sid) {
    const held = acquireWindowsHomeRoot(path, key, user);
    try { expect(held).toBeUndefined(); } finally { held?.close(); }
  }

  it("holds the boot root against replacement only for the duration of the effect", () => {
    const moved = join(root, "moved");
    const held = acquireWindowsHomeRoot(fixture.home, identity, sid);
    expect(held).toBeDefined();
    try {
      expect(() => renameSync(fixture.home, moved)).toThrow();
      expect(() => renameSync(join(root, "profile"), moved)).toThrow();
    } finally {
      held?.close();
    }
    renameSync(fixture.home, moved);
    mkdirSync(fixture.home);
    expectRefused(fixture.home);
    renameSync(join(root, "profile"), join(root, "released"));
  });

  it("binds every submitted phase and stops before a write after permissions change", async () => {
    const { home } = fixture;
    const path = join(home, "guarded.bin");
    const moved = join(root, "moved");
    const writes = bindAveHomeFiles(path);
    await withBoundAtomicWrite(path, bindAveHomeAuthority(path), async () => {
      for (let i = 0; i < 16; i++) {
        await guardAtomicWritePhase(path, async () => {
          await Promise.resolve();
          expect(() => renameSync(home, moved)).toThrow();
          expect(() => renameSync(join(root, "profile"), moved)).toThrow();
        });
      }
      renameSync(home, moved);
      renameSync(moved, home);
      const staged = await writes.createExclusive(path, 0o600);
      try {
        await staged.write(Buffer.from("original"));
        fixture.restamp();
        expect(() => guardAtomicWritePhase(path, () => writeFileSync(path, "unexpected")))
          .toThrow(WindowsAveHomeDaclRefusedError);
        await expect(staged.write(Buffer.from("unexpected"))).rejects.toBeInstanceOf(WindowsAveHomeDaclRefusedError);
      } finally {
        await staged.close();
      }
    });
    expect(readFileSync(path, "utf8")).toBe("original");
  });

  it("requires the sealed object and user and reads the DACL again on the next effect", () => {
    const [other] = readWindowsDacls([root]);
    expectRefused(fixture.home, windowsObjectKey(other));
    expectRefused(fixture.home, identity, "S-1-1-0");
    const held = acquireWindowsHomeRoot(fixture.home, identity, sid);
    expect(held).toBeDefined();
    held?.close();
    fixture.restamp();
    expectRefused(fixture.home);
  });

  it("keeps the root held through the effect, never replays a failure and rejects subsequent ACL drift", async () => {
    const { home } = fixture;
    const path = join(home, "settings.json");
    const moved = join(root, "moved");
    const failure = new Error("effect failed");
    const write = vi.fn(() => {
      expect(() => renameSync(home, moved)).toThrow();
      throw failure;
    });
    expect(() => runAveHomeAuthorityEffect(home, path, write)).toThrow(failure);
    expect(write).toHaveBeenCalledOnce();
    renameSync(home, moved);
    renameSync(moved, home);
    await expect(runAveHomeAuthorityEffect(home, path, async () => {
      await Promise.resolve();
      expect(() => renameSync(home, moved)).toThrow();
      return "done";
    })).resolves.toBe("done");
    renameSync(home, moved);
    renameSync(moved, home);
    fixture.restamp();
    expect(() => runAveHomeAuthorityEffect(home, path, write)).toThrow(WindowsAveHomeDaclRefusedError);
    expect(write).toHaveBeenCalledOnce();
  });

  it("refuses a junction ancestor and non-ordinary spellings of the same root", () => {
    const alias = join(root, "alias");
    symlinkSync(join(root, "profile"), alias, "junction");
    try {
      expectRefused(join(alias, "home"));
    } finally {
      removeLinkOnly(alias);
    }
    expectRefused(win32.toNamespacedPath(fixture.home));
    expectRefused(`${fixture.home}\\..\\home`);
  });
});
