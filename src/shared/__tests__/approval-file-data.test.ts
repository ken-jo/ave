import { describe, expect, it } from "vitest";
import { approvalFileData } from "../approval-file-data.js";

/** Bytes that cover the whole alphabet, so the encoded text looks like real file content. */
const encoded = (bytes: number) => Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 167 + (index >> 8)) % 256)).toString("base64");

describe("approvalFileData", () => {
  it.each([1000, 1001, 1002, 120_000])("reports the decoded size of %i bytes", bytes => {
    expect(approvalFileData(encoded(bytes), {})).toEqual({ bytes, approximate: false });
  });

  it("reads the type of a data URL from the URL, whatever its length or neighbours", () => {
    const url = `data:image/png;base64,${encoded(5)}`;
    expect(approvalFileData(url, { url, mimeType: "audio/wav", filename: "a.png" })).toEqual({ bytes: 5, approximate: false, type: "image/png", name: "a.png" });
    expect(approvalFileData(`data:;base64,${encoded(5)}`, [])).toEqual({ bytes: 5, approximate: false });
  });

  it.each([
    ["a readable data URL", "data:text/plain,delete%20everything"],
    ["a data URL with a broken body", "data:text/plain;base64,delete everything"],
    ["ordinary long text", "Delete the old report and write a new one. ".repeat(100)],
    ["long text without spaces", "DeleteTheOldReport".repeat(100)],
    ["long hex", "9f86d081884c7d65".repeat(200)],
    ["long mixed-case hex", "9F86d081884c7d65".repeat(200)],
    ["a token", "sk8ExampleTokenValue0123456789AbCdEf".repeat(4)],
    ["a dotted token", `${encoded(900)}.${encoded(900)}`],
    ["the URL-safe alphabet", `${encoded(900)}-_-_`],
    ["a cut-off length", encoded(1200).slice(0, -1)],
    ["padding in the middle", `${encoded(1000)}${encoded(1000)}`],
    ["short base64", encoded(600)],
  ])("leaves %s as it is", (_, value) => {
    expect(approvalFileData(value, {})).toBeUndefined();
  });

  it.each([42, null, true, { data: "x" }])("ignores the non-text value %j", value => {
    expect(approvalFileData(value, {})).toBeUndefined();
  });

  it("takes type and name only from fields that state them", () => {
    const data = encoded(1200);
    const size = { bytes: 1200, approximate: false };
    expect(approvalFileData(data, { data, name: "meeting.wav", mime_type: "audio/wav; rate=16000" })).toEqual({ ...size, type: "audio/wav", name: "meeting.wav" });
    expect(approvalFileData(data, { data, name: "Kim", type: "base64" })).toEqual(size);
    expect(approvalFileData(data, { data, name: "label.txt", fileName: "real.bin" })).toEqual({ ...size, name: "real.bin" });
  });

  it("does not give one stated name to two files", () => {
    const front = encoded(1200);
    const back = encoded(1500);
    expect(approvalFileData(front, { front, back, name: "scan.png", mimeType: "image/png" })).toEqual({ bytes: 1200, approximate: false });
  });

  it("marks the size as close when masking cut a piece out, and gives up when it cut much", () => {
    const data = encoded(30_000);
    const masked = `${data.slice(0, 20_000)}[REDACTED:TOKEN]${data.slice(20_040)}`;
    expect(approvalFileData(masked, {})).toEqual({ bytes: 29_970, approximate: true });
    expect(approvalFileData(`${encoded(900)}[REDACTED:TOKEN]`, {})).toBeUndefined();
  });

  it("handles a file of tens of megabytes", () => {
    const data = `${encoded(1200)}${"A".repeat(40_000_000)}`;
    expect(approvalFileData(data, {})?.bytes).toBe(30_001_200);
  });
});
