// Project the core protocol schema from the method table the decoder uses.
// The four method interfaces in src/core-protocol/methods.ts are the source;
// every member's params and result type node becomes a schema.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  SchemaGenerator,
  createFormatter,
  createParser,
  createProgram,
  ts,
  tsApi,
  type CompletedConfig,
} from "ts-json-schema-generator";
import { CORE_PROTOCOL_ERROR_CODES } from "../../src/core-protocol/errors.js";
import { CORE_FRAME_BYTES_MAX } from "../../src/core-protocol/framing.js";
import { CORE_METHOD_NAMES, type CoreSender } from "../../src/core-protocol/methods.js";
import { CORE_PROTOCOL_VERSION } from "../../src/core-protocol/version.js";
import { sortKeys, summaryOf, to2020 } from "./plugin-host-protocol-schema.js";

type JsonSchema = Record<string, unknown>;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Compiler keys and generator globs require forward slashes on every platform.
const POSIX_ROOT = ROOT.replaceAll("\\", "/");
const MESSAGES = "src/core-protocol/messages.ts";
const METHODS = "src/core-protocol/methods.ts";
export const CORE_PROTOCOL_SCHEMA_LABEL = "[core-protocol-schema]";
const LABEL = CORE_PROTOCOL_SCHEMA_LABEL;

const TABLES: ReadonlyArray<{ sender: CoreSender; kind: "request" | "notification"; name: string }> = [
  { sender: "main", kind: "request", name: "MainToCoreRequests" },
  { sender: "main", kind: "notification", name: "MainToCoreNotifications" },
  { sender: "core", kind: "request", name: "CoreToMainRequests" },
  { sender: "core", kind: "notification", name: "CoreToMainNotifications" },
];

function fail(message: string): never {
  throw new Error(`${LABEL} ${message}`);
}

function memberName(member: ts.TypeElement, source: ts.SourceFile): string {
  if (!ts.isPropertySignatureDeclaration(member) || !member.name
    || !(ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
    fail(`a method table entry is not 'method: Shape': ${member.getText(source)}`);
  }
  return member.name.text;
}

// The compiler runs in a child process; close it here so no caller keeps one alive.
export function generateCoreProtocolSchema(): { path: string; text: string } {
  const api = new tsApi.API();
  try {
    return projectCoreProtocolSchema(api);
  } finally {
    api.close();
  }
}

function projectCoreProtocolSchema(api: tsApi.API): { path: string; text: string } {
  const version = CORE_PROTOCOL_VERSION;
  const config: CompletedConfig = {
    ...DEFAULT_CONFIG,
    path: `${POSIX_ROOT}/{${MESSAGES},${METHODS}}`,
    tsconfig: join(ROOT, "tsconfig.json"),
    skipTypeCheck: true,
    expose: "export",
    topRef: false,
    jsDoc: "basic",
    additionalProperties: false,
  };
  const program = createProgram(config, api);
  const generator = new SchemaGenerator(program, createParser(program, config), createFormatter(config), config);
  const source = program.getSourceFile(`${POSIX_ROOT}/${METHODS}`) ?? fail(`the program did not load ${METHODS}`);

  const types: Record<string, unknown> = {};
  const schemaOf = (node: ts.Node): JsonSchema => {
    const { $schema: _draft, definitions, ...root } = generator.createSchemaFromNodes([node]) as JsonSchema & {
      definitions?: Record<string, unknown>;
    };
    for (const [name, definition] of Object.entries(definitions ?? {})) {
      const converted = to2020(definition);
      if (name in types && JSON.stringify(types[name]) !== JSON.stringify(converted)) {
        fail(`two different definitions are both named '${name}'`);
      }
      types[name] = converted;
    }
    return to2020(root) as JsonSchema;
  };

  const directions: Record<CoreSender, { requests: JsonSchema; notifications: JsonSchema }> = {
    main: { requests: {}, notifications: {} },
    core: { requests: {}, notifications: {} },
  };
  for (const table of TABLES) {
    const declaration = source.statements.find(
      (statement): statement is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(statement) && statement.name.text === table.name,
    ) ?? fail(`${table.name} is not an interface in ${METHODS}`);
    const target = table.kind === "request" ? directions[table.sender].requests : directions[table.sender].notifications;
    for (const member of declaration.members) {
      const method = memberName(member, source);
      const description = summaryOf(member) ?? fail(`'${method}' in ${table.name} has no doc comment; it is the method's description`);
      const shape = (member as ts.PropertySignatureDeclaration).type ?? fail(`'${method}' in ${table.name} has no type`);
      if (table.kind === "notification") {
        target[method] = { description, params: schemaOf(shape) };
        continue;
      }
      if (!ts.isTypeLiteralNode(shape)) fail(`'${method}' in ${table.name} is not '{ params; result }'`);
      const parts = new Map(shape.members.map((part) => [memberName(part, source), part as ts.PropertySignatureDeclaration]));
      const params = parts.get("params")?.type ?? fail(`'${method}' in ${table.name} has no params`);
      const result = parts.get("result")?.type ?? fail(`'${method}' in ${table.name} has no result`);
      if (parts.size !== 2) fail(`'${method}' in ${table.name} carries members other than params and result`);
      target[method] = { description, params: schemaOf(params), result: schemaOf(result) };
    }
    const declared = Object.keys(target).sort();
    const decoded = [...CORE_METHOD_NAMES[table.sender][table.kind]].sort();
    if (JSON.stringify(declared) !== JSON.stringify(decoded)) {
      fail(`${table.name} declares [${declared.join(", ")}] but the decoder accepts [${decoded.join(", ")}]`);
    }
  }

  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: `Ave core protocol ${version}`,
    description:
      "Generated by scripts/generate-core-protocol-schema.ts from src/core-protocol; do not edit. "
      + "Every frame is one JSON-RPC 2.0 message serialized to JSON text without raw line breaks, at most "
      + "frameBytesMax UTF-8 bytes. Requests and notifications always carry a params object; replies carry "
      + "exactly one of result and error. Large binary crosses as an artifact reference, never inside a frame. "
      + "mainToCore lists what main sends and coreToMain what the core sends.",
    $defs: {
      protocolVersion: { const: version },
      frameBytesMax: { const: CORE_FRAME_BYTES_MAX },
      requestId: {
        description: "A non-empty string or a safe integer; never null.",
        anyOf: [{ type: "string", minLength: 1 }, { type: "integer" }],
      },
      errorCodes: { enum: [...CORE_PROTOCOL_ERROR_CODES] },
      error: {
        type: "object",
        additionalProperties: false,
        properties: {
          code: { type: "integer" },
          message: { type: "string" },
          data: {
            type: "object",
            additionalProperties: false,
            properties: { code: { enum: [...CORE_PROTOCOL_ERROR_CODES] } },
            required: ["code"],
          },
        },
        required: ["code", "message", "data"],
      },
      mainToCore: directions.main,
      coreToMain: directions.core,
      types,
    },
  };
  return {
    path: `schemas/core-protocol/${version}/protocol.schema.json`,
    text: `${JSON.stringify(sortKeys(schema), null, 2)}\n`,
  };
}
