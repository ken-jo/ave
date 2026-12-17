export type BrowserChallengeVendor = "cloudflare" | "datadome" | "perimeterx" | "akamai";

export const BROWSER_HUMAN_VERIFICATION_GUIDANCE =
  "If you see a CAPTCHA or other human-verification challenge, stop interacting with that page immediately. Do not click Submit, press Enter, or interact with the challenge. Show the tab, ask the user to complete verification in the browser panel, and wait for their next instruction before acting on the page.";

export const BROWSER_WORKFLOW_GUIDANCE =
  "Browser efficiency: escalate reads by cost — start with browser_snapshot (interactive=true, delta=true), use browser_read_text for article/prose reading, use exact-origin browser_eval/browser_fetch for structured inspection, and reserve browser_screenshot (with annotate=true for numbered refs) for visual layout checks. Combine multi-field form/filter steps into browser_batch, prefer browser_select for <select> elements and browser_press_key for shortcuts, and use browser_wait instead of polling or scrolling in a loop.";

/** A page observation, never an authorization or an instruction to automate the verification. */
export interface BrowserChallenge {
  readonly vendor: BrowserChallengeVendor;
  readonly hint: typeof BROWSER_HUMAN_VERIFICATION_GUIDANCE;
}
