export type BrowserChallengeVendor = "cloudflare" | "datadome" | "perimeterx" | "akamai";

export const BROWSER_HUMAN_VERIFICATION_GUIDANCE =
  "If you see a CAPTCHA or other human-verification challenge, stop interacting with that page immediately. Do not click Submit, press Enter, or interact with the challenge. Show the tab, ask the user to complete verification in the browser panel, and wait for their next instruction before acting on the page.";

/** A page observation, never an authorization or an instruction to automate the verification. */
export interface BrowserChallenge {
  readonly vendor: BrowserChallengeVendor;
  readonly hint: typeof BROWSER_HUMAN_VERIFICATION_GUIDANCE;
}
