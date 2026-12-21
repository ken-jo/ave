import { BROWSER_CODE_METHODS, type BrowserCodeMethod } from "../../shared/browser-tools.js";
import { isRecord, isStringArray } from "../../shared/is-record.js";

export type CodeSandboxMethod = BrowserCodeMethod;

export interface CodeSandboxApi {
  readonly namespace: "browser";
  readonly methods: readonly CodeSandboxMethod[];
}

export const BROWSER_CODE_API: CodeSandboxApi = Object.freeze({
  namespace: "browser",
  methods: Object.freeze(Object.keys(BROWSER_CODE_METHODS) as CodeSandboxMethod[]),
});

export function isCodeSandboxMethod(methods: readonly CodeSandboxMethod[], value: unknown): value is CodeSandboxMethod {
  return methods.some(method => method === value);
}

/** A run may narrow the namespace's methods, never add to them. */
export function isCodeSandboxApi(value: unknown): value is CodeSandboxApi {
  return isRecord(value) && value.namespace === BROWSER_CODE_API.namespace && isStringArray(value.methods)
    && value.methods.every(method => isCodeSandboxMethod(BROWSER_CODE_API.methods, method));
}
