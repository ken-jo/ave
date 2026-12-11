import { afterEach, describe, expect, it, vi } from "vitest";

import { t } from "../../i18n/runtime.js";
import * as sandboxCapability from "../../permissions/sandbox-capability.js";
import * as containerPlatform from "../../shared/container-platform.js";
import { withHostRouteRequirement } from "../host-route-requirement.js";

describe.runIf(process.platform === "win32")("drive-space host route", () => {
  afterEach(() => vi.restoreAllMocks());
  const route = (input: Record<string, unknown>) => {
    vi.spyOn(sandboxCapability, "getHostShellExecutionPlan").mockReturnValue({} as never);
    vi.spyOn(containerPlatform, "isWindowsContainerShell").mockReturnValue(true);
    return withHostRouteRequirement(input);
  };

  it.each([
    "Get-PSDrive C",
    "Write-Output 1; gdr C",
    "Write-Output 1\nGet-PSDrive",
    "(Get-PSDrive C).Free",
    "$d = Get-PSDrive C; $d.Used",
    "& Get-PSDrive C",
    "Microsoft.PowerShell.Management\\Get-PSDrive C",
    "\"free: $((Get-PSDrive C).Free)\"",
    "Get-ChildItem | ForEach-Object { gdr C }",
  ])("sends %j to the host for its drive space", (command) => {
    expect(route({ command })).toMatchObject({ executionMode: "host", justification: t("shellExecution.hostFactDriveSpace") });
  });

  it.each([
    "Set-Content n.txt 'gdr'",
    "Set-Content n.txt \"Get-PSDrive\"",
    "Write-Output 1 # gdr",
    "<# Get-PSDrive #> Write-Output 1",
    String.raw`Get-Content .\gdr\a.txt`,
    "Get-Help gdr",
    "Get-Command Get-PSDrive",
    "Write-Output gdr-notes",
  ])("leaves %j contained when no command names the drive cmdlet", (command) => {
    expect(route({ command })).toEqual({ command });
  });

  it("keeps a justification the model gave", () => {
    expect(route({ command: "Get-PSDrive C", justification: "Check free space before the build" }))
      .toEqual({ command: "Get-PSDrive C", executionMode: "host", justification: "Check free space before the build" });
  });
});
