import { execFileSync } from "node:child_process";
import {
  readWindowsDirectoryDacls, type AveHomePrivacyRuntime,
} from "../../shared/ave-home.js";
import { protectWindowsHome } from "../../shared/windows-home-protection.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

export function windowsHomeFixtureRuntime(helper: string, start?: number, fault?: string): AveHomePrivacyRuntime {
  return {
    platform: "win32",
    readDacls: (paths, protect) => readWindowsDirectoryDacls(paths, protect, undefined, true, undefined, targets =>
      protectWindowsHome(targets, undefined, input => execFileSync(helper,
        ["--protect-home-v1", ...(fault ? [fault] : [])], {
          input, windowsHide: true,
          timeout: TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs + TOOL_TIMEOUT_POLICY.windowsAclRequestMs,
          maxBuffer: 4 * 1024 * 1024,
        }), start)),
  };
}
