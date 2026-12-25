import * as Ajv2020Module from "ajv/dist/2020.js";
import type { ErrorObject } from "ajv";
import { resolveAddFormats, resolveAjv, type AjvCtor } from "../plugins/config-schema.js";
import { isRecord } from "../shared/is-record.js";

const Ajv2020 = ((Ajv2020Module as unknown as { default?: unknown }).default ?? Ajv2020Module) as AjvCtor;

/** What does not fit a tool's own schema, one line each; empty when the input fits. Throws for a schema that cannot be checked. */
export function toolInputErrors(schema: unknown, input: unknown, options: {
  /** A field with a default may be left out, although the schema lists it as required. The input itself stays as it is. */
  fillDefaults?: true;
} = {}): string[] {
  if (!isRecord(schema) || schema.$async === true) throw new Error("tool schema cannot be checked");
  const Constructor = typeof schema.$schema === "string" && schema.$schema.includes("2020-12") ? Ajv2020 : resolveAjv();
  const validator = new Constructor({ strict: false, allErrors: true, coerceTypes: false, useDefaults: options.fillDefaults === true, removeAdditional: false });
  resolveAddFormats()(validator);
  const validate = validator.compile(schema);
  return validate(options.fillDefaults ? structuredClone(input) : input) ? [] : (validate.errors ?? []).map(errorLine);
}

function errorLine(error: ErrorObject): string {
  const params = error.params as { missingProperty?: string; additionalProperty?: string; allowedValues?: unknown[] };
  const at = error.instancePath.split("/").slice(1).join(".");
  const field = [at, params.missingProperty ?? params.additionalProperty].filter(Boolean).join(".");
  const what = params.missingProperty !== undefined ? "is required"
    : params.additionalProperty !== undefined ? "is not a field of this tool"
      : params.allowedValues !== undefined ? `must be one of ${params.allowedValues.map(String).join(", ")}` : error.message ?? "does not fit";
  return field ? `\`${field}\` ${what}` : what;
}
