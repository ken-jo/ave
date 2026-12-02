import { resolve, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { MxcImagePathUnverifiedError, MxcInstallAclWeakError } from "../mxc-extension-errors.js";
import { assertMxcRankedHeldReadPath, readMxcHeldReadEvidence } from "../mxc-held-read-evidence.js";
import { openMxcHeldRead } from "../mxc-held-read.js";

const VOLUME = "0x0000000000001234";
const NONCE = "a".repeat(32);
const ROOT = "C:\\Program Files\\Fixture";
const DENIED_DIRECTORY = "C:\\Work\\Protected\\nested\\deny";
const OPERANDS = [
  { path: win32.join(ROOT, "host.exe"), content: false },
  { path: win32.join(ROOT, "target.exe"), content: true },
  { path: "C:\\Work", content: false },
  { path: DENIED_DIRECTORY, content: false },
];

function fixture() {
  const native = (path: string) => `\\Device\\HarddiskVolume1\\${path.slice(3)}`;
  let value = 0;
  const paths = OPERANDS.map(({ path, content }) => {
    const chain = [path];
    for (let part = path; part !== win32.dirname(part); part = win32.dirname(part)) chain.unshift(win32.dirname(part));
    return {
      digest: content ? "b".repeat(64) : null,
      rows: chain.map(entry => {
        const fileId = `0x${(++value).toString(16).padStart(32, "0")}`;
        const directory = !entry.endsWith(".exe");
        return {
          path: entry,
          facts: {
            exists: true,
            canonical: entry,
            volumeSerial: VOLUME,
            fileId,
            volumeSerialNumber: VOLUME,
            fileIndex: VOLUME,
            changeTime: VOLUME,
            attributes: directory ? 0x10 : 0x20,
            reparseTag: 0,
            reparseTarget: null,
            directory,
          },
          handle: String(value),
          security: "00".repeat(20),
          native: native(entry),
          guid: `\\\\?\\Volume{01234567-0123-0123-0123-0123456789ab}\\${entry.slice(3)}`,
          dacl: {
            identity: { volumeSerial: VOLUME, fileId },
            owner: "S-1-5-18",
            protected: true,
            nullDacl: false,
            aces: [],
          },
        };
      }),
    };
  });
  return {
    nonce: NONCE,
    imageToken: `\\\\.\\GLOBALROOT${native(OPERANDS[1].path)}`,
    creationTime: "42",
    installRoot: ROOT,
    paths,
  };
}

describe("Windows held-read evidence", () => {
  it.skipIf(process.platform !== "win32")("refuses a checkout image through the native helper even with packaged resources selected", async () => {
    const resourcePath = resolve("resources");
    const signal = new AbortController().signal;
    configureHostResources({ resourcePath, isPackaged: false });
    await expect(openMxcHeldRead(process.execPath, process.cwd(), [], signal)).rejects.toThrow(MxcImagePathUnverifiedError);
    configureHostResources({ resourcePath, isPackaged: true });
    try {
      await expect(openMxcHeldRead(process.execPath, process.cwd(), [], signal)).rejects.toThrow(MxcImagePathUnverifiedError);
    } finally {
      configureHostResources({ resourcePath, isPackaged: false });
    }
  });

  it("requires the exact requested identity and native install image token", () => {
    const response = fixture();
    expect(readMxcHeldReadEvidence(response, NONCE, OPERANDS).imageToken).toBe(response.imageToken);
    expect(() => readMxcHeldReadEvidence(response, "wrong", OPERANDS)).toThrow(MxcImagePathUnverifiedError);
    expect(() => readMxcHeldReadEvidence({
      ...response,
      imageToken: OPERANDS[1].path,
    }, NONCE, OPERANDS)).toThrow(MxcImagePathUnverifiedError);
    response.paths[1].rows[1].dacl.identity.fileId = `0x${"f".repeat(32)}`;
    expect(() => readMxcHeldReadEvidence(response, NONCE, OPERANDS)).toThrow(MxcImagePathUnverifiedError);
  });

  it("uses the same trusted-writers predicate on every protected install component", () => {
    const response = fixture();
    response.paths[1].rows[1].dacl.owner = "S-1-5-21-1-2-3-1001";
    expect(() => readMxcHeldReadEvidence(response, NONCE, OPERANDS)).toThrow(MxcInstallAclWeakError);
  });

  it("ties ranked admission to the full held chain and refuses mutable operands", () => {
    const response = fixture();
    const rows = response.paths[3].rows;
    const chain = rows.map(row => row.dacl.identity);
    const anchor = chain[chain.length - 1];
    const admitted: Parameters<typeof assertMxcRankedHeldReadPath>[1] = {
      target: DENIED_DIRECTORY, kind: "dir", chain, anchorTarget: DENIED_DIRECTORY, identity: anchor,
    };
    const verify = (obligation: typeof admitted): void => {
      const evidence = readMxcHeldReadEvidence(response, NONCE, OPERANDS);
      assertMxcRankedHeldReadPath(evidence.paths[3], obligation);
    };
    expect(() => verify(admitted)).not.toThrow();
    expect(() => verify({ ...admitted, chain: chain.slice(1) })).toThrow("differs from ranked admission");
    rows[2].dacl.owner = "S-1-5-21-1-2-3-1001";
    expect(() => verify(admitted)).toThrow("namespace cannot be verified");
  });
});
