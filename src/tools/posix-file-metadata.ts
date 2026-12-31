import { fchmodSync, fchownSync, fstatSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";

const requireNative = createRequire(import.meta.url);
const COPYFILE_ACL = 1;
const COPYFILE_XATTR = 4;
const ACL_TYPE_EXTENDED = 0x100;
const ACCESS_ACL = "system.posix_acl_access";
const MAX_ATTRIBUTE_BYTES = 16 * 1024 * 1024;

function checkedSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_ATTRIBUTE_BYTES) {
    throw new Error("Cannot safely read file metadata.");
  }
  return value;
}

/** Copy only metadata that may follow edited text. Never copy data, timestamps, special mode bits or Linux file capabilities. */
function bindMetadata() {
  const ffi = requireNative("koffi") as typeof import("koffi");
  const lib = ffi.load(null);
  const mac = process.platform === "darwin";
  const list = lib.func(mac ? "intptr_t flistxattr(int, void *, size_t, int)" : "intptr_t flistxattr(int, void *, size_t)");
  const get = lib.func(mac ? "intptr_t fgetxattr(int, const char *, void *, size_t, uint32_t, int)"
    : "intptr_t fgetxattr(int, const char *, void *, size_t)");
  const listOptions = mac ? [0] : [];
  const getOptions = mac ? [0, 0] : [];
  const names = (fd: number): string[] => {
    const length = list(fd, null, 0, ...listOptions);
    if (length < 0 && ffi.errno() === constants.errno.ENOTSUP) return [];
    if (!length) return [];
    const bytes = Buffer.alloc(checkedSize(length));
    if (list(fd, bytes, bytes.length, ...listOptions) !== length || bytes.at(-1) !== 0) throw new Error("File metadata changed.");
    const text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) throw new Error("Cannot decode file metadata names.");
    // Provenance belongs to the creating process. Compression belongs to the old file's storage.
    return text.slice(0, -1).split("\0").filter(name => mac
      ? name !== "com.apple.provenance" && name !== "com.apple.decmpfs"
      : name.startsWith("user.") || name === ACCESS_ACL);
  };
  const read = (fd: number, name: string): Buffer => {
    const length = checkedSize(get(fd, name, null, 0, ...getOptions));
    const bytes = Buffer.alloc(length);
    if (get(fd, name, bytes, length, ...getOptions) !== length) throw new Error("File metadata changed.");
    return bytes;
  };

  if (!mac) {
    const set = lib.func("int fsetxattr(int, const char *, const void *, size_t, int)");
    const remove = lib.func("int fremovexattr(int, const char *)");
    return (source: number, target: number) => {
      const original = names(source);
      if (!original.includes(ACCESS_ACL) && names(target).includes(ACCESS_ACL) && remove(target, ACCESS_ACL) !== 0) {
        throw new Error("Cannot clear inherited file access rules.");
      }
      for (const name of original) {
        const bytes = read(source, name);
        if (set(target, name, bytes, bytes.length, 0) !== 0) {
          throw new Error("Cannot preserve file metadata.");
        }
      }
      return () => {
        if (names(target).length !== original.length) throw new Error("Unexpected file metadata.");
        for (const name of original) {
          if (!read(source, name).equals(read(target, name))) throw new Error("Cannot preserve file metadata.");
        }
      };
    };
  }

  const copy = lib.func("int fcopyfile(int, int, void *, uint32_t)");
  const getAcl = lib.func("void *acl_get_fd_np(int, int)");
  const free = lib.func("int acl_free(void *)");
  const size = lib.func("intptr_t acl_size(void *)");
  const encode = lib.func("intptr_t acl_copy_ext(void *, void *, intptr_t)");
  const acl = (fd: number): Buffer => {
    const value = getAcl(fd, ACL_TYPE_EXTENDED);
    if (value === null) {
      if (ffi.errno() === constants.errno.ENOENT) return Buffer.alloc(0);
      throw new Error("Cannot read file access rules.");
    }
    try {
      const bytes = Buffer.alloc(checkedSize(size(value)));
      if (encode(bytes, value, bytes.length) !== bytes.length) throw new Error("Cannot compare file access rules.");
      return bytes;
    } finally { free(value); }
  };
  return (source: number, target: number) => {
    if (copy(source, target, null, COPYFILE_ACL | COPYFILE_XATTR) !== 0 || !acl(source).equals(acl(target))) {
      throw new Error("Cannot preserve file access rules.");
    }
    return () => {
      if (!acl(source).equals(acl(target))) throw new Error("File access rules changed.");
      for (const name of names(source)) {
        if (!read(source, name).equals(read(target, name))) throw new Error("Cannot preserve file metadata.");
      }
    };
  };
}

let copyMetadata: ReturnType<typeof bindMetadata> | undefined;

export function preservePosixFileMetadata(source: number, target: number, original: BigIntStats): () => void {
  const temporary = fstatSync(target, { bigint: true });
  if (temporary.uid !== original.uid || temporary.gid !== original.gid) {
    fchownSync(target, Number(original.uid), Number(original.gid));
  }
  const mode = original.mode & 0o777n;
  fchmodSync(target, Number(mode));
  copyMetadata ??= bindMetadata();
  const verify = copyMetadata(source, target);
  return () => {
    verify();
    const result = fstatSync(target, { bigint: true });
    if (result.uid !== original.uid || result.gid !== original.gid || (result.mode & 0o7777n) !== mode) {
      throw new Error("Cannot preserve file ownership and permissions.");
    }
  };
}
