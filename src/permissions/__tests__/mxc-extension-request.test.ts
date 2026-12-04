import { describe, expect, it } from "vitest";
import { createMxcExtensionRequest } from "../../__tests__/support/mxc-supervisor.js";
import { assertMxcExtensionRequest } from "../mxc-extension-request.js";
import { MxcProcessContractError } from "../mxc-extension-errors.js";

const STAGING_PARENT = "D:\\mxc-runtime\\staging";
const PRIVATE_PARENT = STAGING_PARENT + "\\0123456789abcdef0123456789abcdef";
const STAGING_ROOT = PRIVATE_PARENT + "\\w";
const STAGING_HOME = STAGING_ROOT + "\\home";
const DATA_PARENT = "C:\\profile\\mcp-data";

function requestWithEnumeration(...paths: string[]) {
  const request = createMxcExtensionRequest();
  request.filesystem!.readwritePaths!.push(STAGING_ROOT);
  request.filesystem!.readonlyPaths!.push(DATA_PARENT + "\\own");
  Object.assign(request.environment!, { HOME: STAGING_HOME, LOCALAPPDATA: STAGING_HOME, TEMP: STAGING_ROOT + "\\temp" });
  request.containment = { type: "processcontainer", config: { filesystem: { enumeratePaths: paths } } };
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

  it("accepts enumeration of the holder's exact private parent", () => {
    expect(() => assertMxcExtensionRequest(requestWithEnumeration(PRIVATE_PARENT))).not.toThrow();
  });

  it.each([
    STAGING_ROOT, STAGING_HOME, STAGING_HOME + "\\Packages",
    STAGING_PARENT, "D:\\mxc-runtime", "D:\\", "C:\\", DATA_PARENT, DATA_PARENT + "\\own", "E:\\other",
    PRIVATE_PARENT + "-sibling", PRIVATE_PARENT.replace(/^D:/u, "E:"),
    STAGING_HOME + "\\..\\..", PRIVATE_PARENT + " ", PRIVATE_PARENT + "\\",
  ])("rejects enumeration of %s", (path) => {
    expect(() => assertMxcExtensionRequest(requestWithEnumeration(path))).toThrow(MxcProcessContractError);
  });

  it("rejects more than one enumeration entry", () => {
    expect(() => assertMxcExtensionRequest(requestWithEnumeration(PRIVATE_PARENT, PRIVATE_PARENT))).toThrow(MxcProcessContractError);
  });

  it.each(["readonlyPaths", "readwritePaths"] as const)("rejects enumeration above a separate %s grant", (rank) => {
    const request = requestWithEnumeration(PRIVATE_PARENT);
    request.filesystem![rank]!.push(PRIVATE_PARENT + "\\separate");
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it("rejects enumeration when only a broader write grant is present", () => {
    const request = requestWithEnumeration(PRIVATE_PARENT);
    request.filesystem!.readwritePaths = [STAGING_PARENT];
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it.each([PRIVATE_PARENT, STAGING_PARENT])("rejects enumeration when another write grant covers %s", (path) => {
    const request = requestWithEnumeration(PRIVATE_PARENT);
    request.filesystem!.readwritePaths!.push(path);
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it("rejects the same layout outside the shared staging directory", () => {
    const privateParent = PRIVATE_PARENT.replace("\\staging\\", "\\elsewhere\\");
    const writeRoot = privateParent + "\\w";
    const request = requestWithEnumeration(privateParent);
    request.filesystem!.readwritePaths = [writeRoot];
    Object.assign(request.environment!, { HOME: writeRoot + "\\home", LOCALAPPDATA: writeRoot + "\\home", TEMP: writeRoot + "\\temp" });
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it.each(["MXC_BIN_DIR", "mxc_bin_dir"])("rejects a native binary-directory override named %s", (name) => {
    const request = createMxcExtensionRequest();
    request.environment![name] = "C:\\override";
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

});
