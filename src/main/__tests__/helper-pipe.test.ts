import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMxcImageDaclReader } from "../../permissions/mxc-supervisor-image-dacl.js";
import { createHelperPipe, helperPipeApi } from "../helper-pipe.js";

describe.runIf(process.platform === "win32")("private helper pipe policy", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([true, false])("opens one local instance for only the process user, host writes %s", hostWrites => {
    const api = helperPipeApi();
    const create = vi.spyOn(api, "create");
    const pipe = createHelperPipe(hostWrites);
    try {
      const [name, flags, mode, instances] = create.mock.calls[0];
      expect(name).toMatch(/^\\\\\.\\pipe\\ave-core-[a-f0-9-]{36}$/);
      expect(flags & 0x80000).toBe(0x80000); // FILE_FLAG_FIRST_PIPE_INSTANCE
      expect(mode & 8).toBe(8); // PIPE_REJECT_REMOTE_CLIENTS
      expect(instances).toBe(1);
      const read = createMxcImageDaclReader(api.ffi, api.kernel, api.security);
      const acl = read(pipe.child);
      expect(acl).toEqual({
        owner: api.userSid(), nullDacl: false,
        aces: [{ type: 0, flags: 0, mask: expect.any(Number), sid: api.userSid() }],
      });
    } finally {
      api.close(pipe.parent);
      api.close(pipe.child);
    }
  });

  it("fails closed if another server already owns the name", () => {
    const api = helperPipeApi();
    const name = "\\\\.\\pipe\\other-" + randomUUID();
    const create = api.create;
    const other = create(name, 2, 8, 2, 4096, 4096, 0, null);
    expect(BigInt(other)).not.toBe(-1n);
    try {
      const collision = vi.spyOn(api, "create").mockImplementation((_name, ...args) => create(name, ...args));
      expect(() => createHelperPipe(true)).toThrow(/pipe creation/);
      expect(collision).toHaveBeenCalledOnce();
    } finally {
      api.close(other);
    }
  });
});
