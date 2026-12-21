import AdmZip from "adm-zip";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished } from "vitest";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, type MarketplaceArtifactLimits } from "../../marketplace-artifact-limits.js";
import type { PluginDependencyArtifact } from "../../public-contract.js";
import { extractVerifiedArtifact } from "../archive.js";
import { withDecodedXz } from "../xz.js";
import { sha256Hex as sha } from "../../../lib/hex-digest-equal.js";
import { useConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import { bootWindowsHomeDriftFixture } from "../../../__tests__/support/windows-home-drift.js";
import { DEPENDENCY_STAGING_DIR, sweepDependencyStaging } from "../staging.js";
import { TAR_XZ_SONAME, XZ_BLOCKS_LP2, XZ_PLAIN_SHA256, XZ_TWO_STREAMS } from "./xz-fixtures.js";

/** One ustar member: enough header to exercise every type the extractor must judge. */
function zipEntry(zip: AdmZip, name: string): AdmZip.IZipEntry {
  const entry = zip.getEntry(name);
  if (entry === null) throw new Error(`fixture has no ${name}`);
  return entry;
}

function tarMember(name: string, type: string, data: Buffer = Buffer.alloc(0), linkname = ""): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(type, 156);
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

function tarOf(...members: Buffer[]): Buffer {
  return Buffer.concat([...members, Buffer.alloc(1024)]);
}

function artifact(overrides: Partial<PluginDependencyArtifact> = {}): PluginDependencyArtifact {
  return {
    url: "https://downloads.example.com/tool.tar.gz",
    sha256: "0".repeat(64),
    size: 1,
    archive: "tar.gz",
    executables: { tool: "bin/tool" },
    ...overrides,
  };
}

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "dependency-archive-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function decode(bytes: Buffer, cap: number) {
  const dir = await scratch();
  const source = join(dir, "input.xz");
  await writeFile(source, bytes);
  return withDecodedXz(source, bytes.length, cap, async () => {}, (path) => readFile(path));
}

async function extract(bytes: Buffer, overrides: Partial<PluginDependencyArtifact> = {}, limits: Partial<MarketplaceArtifactLimits> = {}, allowSymlinks = true) {
  const staging = await scratch();
  const verifiedPath = join(await scratch(), "download");
  await writeFile(verifiedPath, bytes);
  return extractVerifiedArtifact({
    dependencyId: "tool",
    artifact: artifact({ ...overrides, size: bytes.length }),
    verifiedPath, staging, requireSpace: async () => {},
    limits: { ...DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, ...limits },
    allowSymlinks,
  });
}

describe("withDecodedXz", () => {
  it("decodes blocks whose dictionaries start at unaligned offsets with lc=2 lp=2 pb=2", async () => {
    const out = await decode(Buffer.from(XZ_BLOCKS_LP2, "base64"), 1 << 20);
    expect(out.length).toBe(2000);
    expect(sha(out)).toBe(XZ_PLAIN_SHA256);
  });

  it("decodes concatenated streams with different properties and check types", async () => {
    const out = await decode(Buffer.from(XZ_TWO_STREAMS, "base64"), 1 << 20);
    expect(out.length).toBe(4000);
    expect(sha(out.subarray(0, 2000))).toBe(XZ_PLAIN_SHA256);
    expect(sha(out.subarray(2000))).toBe(XZ_PLAIN_SHA256);
  });

  it("stops at the output cap instead of decoding past it", async () => {
    await expect(decode(Buffer.from(XZ_TWO_STREAMS, "base64"), 2500)).rejects.toMatchObject({ code: "dependency-archive-limit" });
  });

  it("refuses a corrupted block instead of returning wrong bytes", async () => {
    const bytes = Buffer.from(XZ_BLOCKS_LP2, "base64");
    bytes[200] = bytes[200] ^ 0x55;
    await expect(decode(bytes, 1 << 20)).rejects.toMatchObject({ code: "dependency-archive-invalid" });
  });
});

describe.runIf(process.platform === "win32")("staging write admission", () => {
  useConfigurationOwner();

  it.each(["file", "tar.xz"] as const)("stops %s output when home permissions change after open", async (archive) => {
    const fixture = bootWindowsHomeDriftFixture(await scratch());
    try {
      const staging = join(fixture.home, DEPENDENCY_STAGING_DIR);
      await mkdir(staging);
      const verifiedPath = join(staging, "download");
      const bytes = archive === "file" ? randomBytes(384 * 1024) : Buffer.from(TAR_XZ_SONAME, "base64");
      const target = archive === "file" ? join(staging, "bin/tool") : `${verifiedPath}.tar`;
      await writeFile(verifiedPath, bytes);
      let accepted = 0;
      const result = extractVerifiedArtifact({
        dependencyId: "tool", artifact: artifact({ archive, size: bytes.length }), verifiedPath, staging,
        limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, allowSymlinks: false,
        requireSpace: async (size) => {
          if (archive === "file" && accepted === 0) accepted = size;
          else fixture.restamp();
        },
      });
      await expect(result).rejects.toMatchObject({ cause: { reason: "permissions", path: target } });
      expect((await readFile(target)).equals(bytes.subarray(0, accepted))).toBe(true);
      await expect(sweepDependencyStaging(fixture.home)).rejects.toMatchObject({ reason: "permissions", path: staging });
      expect((await readFile(verifiedPath)).equals(bytes)).toBe(true);
    } finally {
      fixture.close();
    }
  });
});

describe("extractVerifiedArtifact", () => {
  it("checks extended tar link targets in UTF-8 bytes before resolving links", async () => {
    const tar = tarOf(tarMember("long", "K", Buffer.from("é".repeat(2049))), tarMember("link", "2", undefined, "short"));
    await expect(extract(gzipSync(tar, { level: 0 }))).rejects.toMatchObject({
      code: "dependency-archive-limit", message: expect.stringContaining("link target"),
    });
  });

  it("charges all retained link targets even when the member names are short", async () => {
    const target = tarMember("long", "K", Buffer.from("x".repeat(4096)));
    const members = Array.from({ length: 1025 }, (_, i) => [target, tarMember(`link${i}`, "2", undefined, "short")]);
    await expect(extract(gzipSync(tarOf(...members.flat()), { level: 0 }))).rejects.toMatchObject({
      code: "dependency-archive-limit", message: expect.stringContaining("link targets"),
    });
  });

  it("charges implicit directories to the combined path budget", async () => {
    const members = Array.from({ length: 12 }, (_, i) => [
      tarMember("long", "L", Buffer.from(`${i}${"x".repeat(3800)}${"/a".repeat(120)}`)),
      tarMember("dir", "5"),
    ]);
    await expect(extract(gzipSync(tarOf(...members.flat()), { level: 0 }))).rejects.toMatchObject({
      code: "dependency-archive-limit", message: expect.stringContaining("entry paths"),
    });
  });

  it("checks zip link sizes before buffering the target", async () => {
    const zip = new AdmZip();
    zip.addFile("link", Buffer.alloc(4097, 97));
    zipEntry(zip, "link").attr = (0o120777 << 16) >>> 0;
    zipEntry(zip, "link").header.method = 0;
    await expect(extract(zip.toBuffer(), { archive: "zip" })).rejects.toMatchObject({
      code: "dependency-archive-limit", message: expect.stringContaining("link target"),
    });
  });

  it("keeps an in-root soname symlink from a tar.xz and strips the leading folder", async () => {
    const tree = await extract(Buffer.from(TAR_XZ_SONAME, "base64"), { archive: "tar.xz", stripComponents: 1, executables: { ffmpeg: "bin/ffmpeg" } });
    expect(tree.entries.get("lib/libavcodec.so.61")).toEqual({ kind: "symlink", path: "lib/libavcodec.so.61", target: "libavcodec.so.61.19.100" });
    expect(tree.entries.get("bin/ffmpeg")?.kind).toBe("file");
  });

  it("refuses every archive symlink where symlinks are not admitted (Windows)", async () => {
    await expect(extract(Buffer.from(TAR_XZ_SONAME, "base64"), { archive: "tar.xz", stripComponents: 1, executables: { ffmpeg: "bin/ffmpeg" } }, {}, false))
      .rejects.toThrow(/symbolic link, which Windows refuses/);
  });

  it.each(["tar.gz", "tar.xz"] as const)("stops %s at the ratio limit before processing a corrupt trailer", async (archive) => {
    const bytes = archive === "tar.gz"
      ? gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.alloc(512 * 1024))))
      : Buffer.from(TAR_XZ_SONAME, "base64");
    bytes[bytes.length - 1] ^= 1;
    await expect(extract(bytes, { archive }, { maxCompressionRatio: 2 })).rejects.toMatchObject({ code: "dependency-archive-limit" });
  });

  it("caps the decoded tar.xz output", async () => {
    await expect(extract(Buffer.from(TAR_XZ_SONAME, "base64"), { archive: "tar.xz", stripComponents: 1, executables: { ffmpeg: "bin/ffmpeg" } },
      { maxTotalUncompressedBytes: 1, maxEntryCount: 1 })).rejects.toMatchObject({ code: "dependency-archive-limit" });
  });

  it("refuses a traversing tar entry (zip-slip)", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("../evil", "0", Buffer.from("x"))));
    await expect(extract(tar)).rejects.toThrow(/traversal/);
  });

  it("refuses an absolute tar entry", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("/etc/evil", "0", Buffer.from("x"))));
    await expect(extract(tar)).rejects.toMatchObject({ code: "dependency-archive-invalid" });
  });

  it("refuses a hard link", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("bin/alias", "1", Buffer.alloc(0), "bin/tool")));
    await expect(extract(tar)).rejects.toThrow(/hard link/);
  });

  it("refuses a symlink that escapes the root", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("lib/escape", "2", Buffer.alloc(0), "../../outside")));
    await expect(extract(tar)).rejects.toThrow(/resolves outside the root/);
  });

  it("refuses a symlink that escapes through another link", async () => {
    const tar = gzipSync(tarOf(
      tarMember("bin/tool", "0", Buffer.from("x")),
      tarMember("lib/up", "2", Buffer.alloc(0), "../bin"),
      tarMember("lib/chain", "2", Buffer.alloc(0), "up/../../../x"),
    ));
    await expect(extract(tar)).rejects.toThrow(/resolves outside the root/);
  });

  it("refuses an absolute symlink target and an entry below a symlink", async () => {
    await expect(extract(gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("lib/abs", "2", Buffer.alloc(0), "/usr/lib/libc.so")))))
      .rejects.toThrow(/not a relative POSIX path/);
    await expect(extract(gzipSync(tarOf(
      tarMember("bin/tool", "0", Buffer.from("x")),
      tarMember("lib", "2", Buffer.alloc(0), "bin"),
      tarMember("lib/inner", "0", Buffer.from("x")),
    )))).rejects.toThrow(/below the symbolic link/);
  });

  it("refuses devices and FIFOs", async () => {
    await expect(extract(gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("dev/null", "3")))))
      .rejects.toThrow(/unsupported type/);
    await expect(extract(gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("pipe", "6")))))
      .rejects.toThrow(/unsupported type/);
  });

  it("charges shared parents once even when listed after their children", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0"), tarMember("bin/sub/a", "0"), tarMember("bin/", "5")));
    await expect(extract(tar, {}, { maxEntryCount: 3 })).rejects.toMatchObject({ code: "dependency-archive-limit" });
    expect((await extract(tar, {}, { maxEntryCount: 4 })).entries.size).toBe(4);
  });

  it("bounds directory depth before expanding implicit parents", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0"), tarMember("././@LongLink", "L", Buffer.from(`${"a/".repeat(129)}\0`)), tarMember("a", "5")));
    await expect(extract(tar)).rejects.toMatchObject({ code: "dependency-archive-limit" });
  });

  it("refuses case-colliding folders that the archive lists only implicitly", async () => {
    await expect(extract(gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("Lib/a", "0", Buffer.from("x")), tarMember("lib/b", "0", Buffer.from("y"))))))
      .rejects.toThrow(/collides/);
  });

  it("refuses case-colliding entries and a missing declared executable", async () => {
    await expect(extract(gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.from("x")), tarMember("BIN/TOOL", "0", Buffer.from("y"))))))
      .rejects.toThrow(/collides/);
    await expect(extract(gzipSync(tarOf(tarMember("bin/other", "0", Buffer.from("x"))))))
      .rejects.toThrow(/is not a regular file in the extracted root/);
  });

  it("caps the gzip output", async () => {
    const tar = gzipSync(tarOf(tarMember("bin/tool", "0", Buffer.alloc(64 * 1024))));
    await expect(extract(tar, {}, { maxTotalUncompressedBytes: 1024, maxEntryCount: 1 })).rejects.toMatchObject({ code: "dependency-archive-limit" });
  });

  it.each(["tar.gz", "zip"] as const)("streams a %s file to staging and checks available space between writes", async (archive) => {
    const content = randomBytes(384 * 1024);
    const zip = new AdmZip();
    zip.addFile("bin/tool", content);
    const bytes = archive === "zip" ? zip.toBuffer() : gzipSync(tarOf(tarMember("bin/tool", "0", content)));
    const staging = await scratch();
    const verifiedPath = join(await scratch(), "archive");
    await writeFile(verifiedPath, bytes);
    const writes: number[] = [];
    const tree = await extractVerifiedArtifact({
      dependencyId: "tool", artifact: artifact({ archive, size: bytes.length }), verifiedPath, staging,
      requireSpace: async (size) => { writes.push(size); },
      limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, allowSymlinks: false,
    });
    expect(writes.length).toBeGreaterThan(1);
    expect(writes.reduce((total, size) => total + size, 0)).toBe(content.length);
    expect(tree.entries.get("bin/tool")).toMatchObject({ kind: "file", data: { sha256: sha(content) } });
    expect(sha(await readFile(join(staging, "bin/tool")))).toBe(sha(content));
  });

  it("checks a stored zip entry's checksum as it is written", async () => {
    const zip = new AdmZip();
    zip.addFile("bin/tool", Buffer.from("payload"));
    zipEntry(zip, "bin/tool").header.method = 0;
    const bytes = zip.toBuffer();
    const offset = bytes.indexOf("payload");
    expect(offset).toBeGreaterThan(0);
    bytes[offset] ^= 1;
    await expect(extract(bytes, { archive: "zip" })).rejects.toThrow(/checksum mismatch/);
  });

  it("reads a zip with an in-root symlink and refuses one that escapes", async () => {
    const symlinkAttr = (0o120777 << 16) >>> 0;
    const zip = new AdmZip();
    zip.addFile("bin/tool", Buffer.from("x"));
    zip.addFile("bin/tool-link", Buffer.from("tool"));
    zipEntry(zip, "bin/tool-link").attr = symlinkAttr;
    const tree = await extract(zip.toBuffer(), { archive: "zip" });
    expect(tree.entries.get("bin/tool-link")).toMatchObject({ kind: "symlink", target: "tool" });

    const bad = new AdmZip();
    bad.addFile("bin/tool", Buffer.from("x"));
    bad.addFile("bin/out", Buffer.from("../../x"));
    zipEntry(bad, "bin/out").attr = symlinkAttr;
    await expect(extract(bad.toBuffer(), { archive: "zip" })).rejects.toThrow(/resolves outside the root/);
  });

  it("places a single-file artifact at its executable path", async () => {
    const tree = await extract(Buffer.from("binary"), { archive: "file", executables: { tool: "tool.exe" } });
    expect(tree.entries.get("tool.exe")).toMatchObject({ kind: "file" });
  });
});
