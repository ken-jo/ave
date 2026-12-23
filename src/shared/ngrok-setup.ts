import type { SubscriptionRuntimeInstallCommand, SubscriptionRuntimeInstallGuidance, SubscriptionRuntimeInstallPlatform } from "./subscription-runtime.js";

/** The pages ngrok's own documentation gives for each system. */
export const NGROK_INSTALL_PAGES: Record<SubscriptionRuntimeInstallPlatform, { readonly store?: string; readonly download: string }> = {
  win32: { store: "https://apps.microsoft.com/detail/9mvs1j51gmk6", download: "https://ngrok.com/download/windows" },
  darwin: { download: "https://ngrok.com/download/mac-os" },
  linux: { download: "https://ngrok.com/download/linux" },
};

const COMMANDS: readonly SubscriptionRuntimeInstallCommand[] = [
  { platforms: ["win32"], label: "WinGet (Microsoft Store)", command: "winget install ngrok -s msstore" },
  { platforms: ["darwin"], label: "Homebrew", command: "brew install ngrok" },
  { platforms: ["linux"], label: "Snap", command: "snap install ngrok" },
];

export const NGROK_INSTALL_GUIDANCE: Pick<SubscriptionRuntimeInstallGuidance, "commands"> = { commands: COMMANDS };

/** ngrok's own sign-in, which the user runs with their token. */
export const NGROK_SIGN_IN_COMMAND = "ngrok config add-authtoken";
