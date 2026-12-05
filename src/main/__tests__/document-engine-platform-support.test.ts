import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { isLinuxSocketFilterProven } from "../../permissions/mxc-linux.js";
import {
  _setDocumentEngineAppCandidatesForTest,
  getDocumentEngineInstallationState,
  getVerifiedDocumentEngineInstallation,
  installDocumentEngine,
} from "../document-engine-installation.js";

vi.mock("../../permissions/mxc-linux.js", () => ({ isLinuxSocketFilterProven: vi.fn() }));

withSourceHostResources();

const HOST_PLATFORM = process.platform;
let home: string;
let previousHome: string | undefined;

beforeEach(async () => {
  previousHome = process.env.AVE_HOME;
  home = await mkdtemp(join(tmpdir(), "ave-engine-platform-"));
  process.env.AVE_HOME = home;
  _setDocumentEngineAppCandidatesForTest([{ root: join(home, "absent"), executable: join(home, "absent", "soffice"), unopkg: join(home, "absent", "unopkg") }]);
});

afterEach(async () => {
  setProcessPlatform(HOST_PLATFORM);
  vi.mocked(isLinuxSocketFilterProven).mockReset();
  _setDocumentEngineAppCandidatesForTest(undefined);
  if (previousHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("document engine platform support", () => {
  it("reports the engine as unsupported on win32 and refuses before any download", async () => {
    setProcessPlatform("win32");
    _setDocumentEngineAppCandidatesForTest(undefined);
    expect((await getDocumentEngineInstallationState()).phase).toBe("unsupported");
    expect(await getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await expect(installDocumentEngine(() => {}, new AbortController().signal)).rejects.toMatchObject({ code: "unsupported-platform" });
  });

  it("reports app-missing on Linux with a passing boot proof and refuses the extension install", async () => {
    setProcessPlatform("linux");
    vi.mocked(isLinuxSocketFilterProven).mockReturnValue(true);
    expect((await getDocumentEngineInstallationState()).phase).toBe("app-missing");
    expect(await getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await expect(installDocumentEngine(() => {}, new AbortController().signal))
      .rejects.toMatchObject({ code: "app-missing" });
  });

  it("reports unsupported on Linux without a boot proof even when the app is missing", async () => {
    setProcessPlatform("linux");
    vi.mocked(isLinuxSocketFilterProven).mockReturnValue(false);
    expect(await getDocumentEngineInstallationState()).toMatchObject({
      phase: "unsupported", error: "linux-socket-filter-unavailable",
    });
    expect(await getVerifiedDocumentEngineInstallation(new AbortController().signal)).toBeNull();
    await expect(installDocumentEngine(() => {}, new AbortController().signal))
      .rejects.toMatchObject({ code: "linux-socket-filter-unavailable" });
  });
});
