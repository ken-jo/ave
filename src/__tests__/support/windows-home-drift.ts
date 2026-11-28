import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { vi } from "vitest";
import { setFixtureOwner } from "./fixture-owner.js";
import {
  _resetAveHomePrivacyForTest, ensureAveHomePrivate, setAveHomePrivacyAtBoot, win32SystemBinary,
} from "../../shared/ave-home.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot } from "../../shared/ave-home-trust.js";

export function bootWindowsHomeDriftFixture(parent: string) {
  setFixtureOwner(parent);
  const home = join(parent, "home");
  vi.stubEnv("AVE_HOME", home);
  const privacy = ensureAveHomePrivate(home);
  if (privacy.enforcement !== "win32-dacl") throw new Error(JSON.stringify(privacy));
  setAveHomePrivacyAtBoot(privacy);
  migrateAveHomeConfiguration(home);
  evaluateAveHomeTrustAtBoot(home);
  return {
    home,
    restamp: () => {
      execFileSync(win32SystemBinary("icacls"), [home, "/grant", "*S-1-1-0:W", "/q"], {
        windowsHide: true, stdio: "pipe",
      });
    },
    close: () => {
      _resetAveHomeTrustForTest();
      _resetAveHomePrivacyForTest();
      vi.unstubAllEnvs();
    },
  };
}
