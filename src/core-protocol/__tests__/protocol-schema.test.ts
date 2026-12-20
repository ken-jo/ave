/** The committed core protocol schema must equal what the method table generates, and must validate real params. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Ajv2020Module from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { generateCoreProtocolSchema } from "../../../scripts/lib/core-protocol-schema.js";
import { CORE_PROTOCOL_ERROR_CODES } from "../errors.js";
import { CORE_FRAME_BYTES_MAX } from "../framing.js";
import { CORE_METHOD_NAMES } from "../methods.js";
import { CORE_PROTOCOL_VERSION } from "../version.js";

type JsonSchema = Record<string, unknown>;
interface MethodEntry {
  readonly description: string;
  readonly params: JsonSchema;
  readonly result?: JsonSchema;
}
interface Direction {
  readonly requests: Record<string, MethodEntry>;
  readonly notifications: Record<string, MethodEntry>;
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const generated = generateCoreProtocolSchema();
const SCHEMA = JSON.parse(generated.text) as {
  $defs: {
    protocolVersion: { const: string };
    frameBytesMax: { const: number };
    errorCodes: { enum: string[] };
    mainToCore: Direction;
    coreToMain: Direction;
    types: JsonSchema;
  };
};

const Ajv2020 = (Ajv2020Module as unknown as { default?: unknown }).default ?? Ajv2020Module;
// biome-ignore lint/suspicious/noExplicitAny: the module's default export shape differs between CJS and ESM loads.
const ajv = new (Ajv2020 as any)({ strict: true, allowUnionTypes: true, allErrors: true });
function entryOf(table: Record<string, MethodEntry>, method: string): MethodEntry {
  const entry = table[method];
  if (!entry) throw new Error(`the schema has no entry for '${method}'`);
  return entry;
}

const compile = (schema: JsonSchema) =>
  ajv.compile({ ...schema, $defs: { types: SCHEMA.$defs.types } }) as (value: unknown) => boolean;

describe("core protocol schema", () => {
  it("matches the committed snapshot", () => {
    expect(generated.path).toBe(`schemas/core-protocol/${CORE_PROTOCOL_VERSION}/protocol.schema.json`);
    expect(readFileSync(join(REPO_ROOT, generated.path), "utf-8").replace(/\r\n/g, "\n")).toBe(generated.text);
  });

  it("names every method the decoder accepts, with a description, and the constants it enforces", () => {
    const tables = { main: SCHEMA.$defs.mainToCore, core: SCHEMA.$defs.coreToMain } as const;
    for (const sender of ["main", "core"] as const) {
      expect(Object.keys(tables[sender].requests).sort()).toEqual([...CORE_METHOD_NAMES[sender].request].sort());
      expect(Object.keys(tables[sender].notifications).sort()).toEqual([...CORE_METHOD_NAMES[sender].notification].sort());
      for (const entry of Object.values(tables[sender].requests)) {
        expect(entry.description.length).toBeGreaterThan(0);
        expect(entry.result).toBeDefined();
      }
    }
    expect(SCHEMA.$defs.protocolVersion.const).toBe(CORE_PROTOCOL_VERSION);
    expect(SCHEMA.$defs.frameBytesMax.const).toBe(CORE_FRAME_BYTES_MAX);
    expect(SCHEMA.$defs.errorCodes.enum).toEqual([...CORE_PROTOCOL_ERROR_CODES]);
  });

  it("compiles every params and result schema under strict validation", () => {
    for (const direction of [SCHEMA.$defs.mainToCore, SCHEMA.$defs.coreToMain]) {
      for (const entry of [...Object.values(direction.requests), ...Object.values(direction.notifications)]) {
        expect(() => compile(entry.params)).not.toThrow();
        const { result } = entry;
        if (result) expect(() => compile(result)).not.toThrow();
      }
    }
  });

  it("validates real params and refuses unknown members", () => {
    const turnStart = compile(entryOf(SCHEMA.$defs.mainToCore.requests, "turn/start").params);
    const params = {
      deadlineMs: 1000,
      threadId: "th",
      loop: "pane:3",
      input: "hello",
      origin: "user",
      clientRequestId: "c1",
      attachments: [{ artifactId: "a1" }],
    };
    expect(turnStart(params)).toBe(true);
    expect(turnStart({ ...params, loop: "elsewhere" })).toBe(false);
    expect(turnStart({ ...params, extra: true })).toBe(false);
    expect(turnStart({ ...params, attachments: [{ artifactId: "a1", bytes: "AAAA" }] })).toBe(false);

    const turnEvent = compile(entryOf(SCHEMA.$defs.coreToMain.notifications, "turn/event").params);
    const event = { epoch: 1, threadId: "th", turnId: "t", seq: 0, event: { kind: "assistant.text.delta", text: "hi" } };
    expect(turnEvent(event)).toBe(true);
    expect(turnEvent({ ...event, event: { text: "no kind" } })).toBe(false);
    expect(turnEvent({ ...event, event: { kind: "assistant.unknown", text: "hi" } })).toBe(false);
  });
});
