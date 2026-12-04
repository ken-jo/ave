import { describe, expect, it } from "vitest";
import { createMxcExtensionRequest } from "../../__tests__/support/mxc-supervisor.js";
import { assertMxcExtensionRequest } from "../mxc-extension-request.js";
import { MxcProcessContractError } from "../mxc-extension-errors.js";

const STAGING_PARENT = "D:\\mxc-runtime\\staging";
const STAGING_ROOT = STAGING_PARENT + "\\0123456789abcdef0123456789abcdef";
const STAGING_HOME = STAGING_ROOT + "\\home";
const DATA_PARENT = "C:\\profile\\mcp-data";

function requestWithEnumeration(path: string) {
  const request = createMxcExtensionRequest();
  request.filesystem!.readwritePaths!.push(STAGING_ROOT);
  request.filesystem!.readonlyPaths!.push(DATA_PARENT + "\\own");
  Object.assign(request.environment!, { HOME: STAGING_HOME, LOCALAPPDATA: STAGING_HOME, TEMP: STAGING_ROOT + "\\temp" });
  request.containment = { type: "processcontainer", config: { filesystem: { enumeratePaths: [path] } } };
  return request;
}

describe("sealed extension request boundary", () => {
  it("accepts the fixed UI-enabled, endpoint-scoped request without widening paths", () => {
    const request = createMxcExtensionRequest(), before = JSON.stringify(request);
    expect(() => assertMxcExtensionRequest(request)).not.toThrow();
    expect(JSON.stringify(request)).toBe(before);
    expect(request.filesystem?.readonlyPaths).not.toContain("C:\\");
  });

  it.each(["ui", "telemetry", "inheritance", "backend", "cwd", "drive-root", "proxy", "environment", "enumeration"])("rejects invalid %s policy", (which) => {
    const request = createMxcExtensionRequest();
    switch (which) {
      case "ui": request.ui!.disable = true; break;
      case "telemetry": Object.assign(request, { telemetry: {} }); break;
      case "inheritance": request.inheritDefaultEnvironment = true; break;
      case "backend": request.containment = { type: "process" }; break;
      case "cwd": request.workingDirectory = "D:\\outside"; break;
      case "drive-root": request.filesystem!.readonlyPaths!.push("C:\\"); break;
      case "proxy": request.network!.runtimeConfig!.networkProxy = "http://example.test:80"; break;
      case "environment": request.environment!.MXC_FFI_DIR = "C:\\override"; break;
      case "enumeration": if (request.containment?.type === "processcontainer") delete request.containment.config!.filesystem!.enumeratePaths; break;
    }
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it.each([STAGING_ROOT, STAGING_HOME, STAGING_HOME + "\\Packages"])("accepts enumeration within the staging grant at %s", (path) => {
    expect(() => assertMxcExtensionRequest(requestWithEnumeration(path))).not.toThrow();
  });

  it.each([
    STAGING_PARENT, "D:\\mxc-runtime", "D:\\", DATA_PARENT, DATA_PARENT + "\\own", "E:\\other",
    STAGING_ROOT + "-sibling\\home", STAGING_HOME + "\\..\\..", STAGING_HOME + "\\.. \\.. ",
  ])("rejects enumeration of %s", (path) => {
    expect(() => assertMxcExtensionRequest(requestWithEnumeration(path))).toThrow(MxcProcessContractError);
  });

  it("rejects enumeration above a separate grant inside staging", () => {
    const request = requestWithEnumeration(STAGING_HOME);
    request.filesystem!.readonlyPaths!.push(STAGING_HOME + "\\separate");
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it("rejects enumeration when only a broader write grant is present", () => {
    const request = requestWithEnumeration(STAGING_HOME);
    request.filesystem!.readwritePaths = [STAGING_PARENT];
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it.each(["MXC_BIN_DIR", "mxc_bin_dir"])("rejects a native binary-directory override named %s", (name) => {
    const request = createMxcExtensionRequest();
    request.environment![name] = "C:\\override";
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

});
