import { browserOrigin } from "../shared/browser-tools.js";
import { validateExternalUrl } from "../shared/external-url.js";
import type { BrowserSiteChoice } from "../shared/permissions-events.js";
import { onSessionSiteRevoked, revokeSessionSiteOrigin, sessionSiteOriginAllowed } from "./user-approval-store.js";

/**
 * Agent-browser site grants. One conversation grant per exact origin covers both opening the site and fetching it with web_fetch
 * (owner decision 2026-12-11, "fetch 는 두개를 묶도록하자"): a site card's "this site" answer is read by web_fetch through
 * `allowsExactOrigin`, and a web_fetch conversation allow for an origin is read here. "Any site" stays a browser-only grant.
 */
export class BrowserSitePermissions {
  private readonly sessions = new Map<string, Set<string>>();
  private readonly revocationListeners = new Set<(sessionId: string, origin: string) => void>();

  onRevoked(listener: (sessionId: string, origin: string) => void): () => void {
    const unsubscribe = onSessionSiteRevoked(listener);
    this.revocationListeners.add(listener);
    return () => {
      unsubscribe();
      this.revocationListeners.delete(listener);
    };
  }

  private notifyRevoked(sessionId: string, origin: string): void {
    for (const listener of this.revocationListeners) {
      listener(sessionId, origin);
    }
  }

  allows(sessionId: string, url: string): boolean {
    const origin = browserOrigin(url);
    const allowed = this.sessions.get(sessionId);
    return validateExternalUrl(url).ok && origin !== null
      && (allowed?.has("*") === true || allowed?.has(origin) === true || sessionSiteOriginAllowed(sessionId, origin));
  }

  /** The site card's grant for this exact origin; the any-site grant does not count. */
  allowsExactOrigin(sessionId: string, url: string): boolean {
    const origin = browserOrigin(url);
    return validateExternalUrl(url).ok && origin !== null && this.sessions.get(sessionId)?.has(origin) === true;
  }

  /** Any conversation grant that names this exact origin (either the site card's "this site" answer or a remembered web_fetch origin allow); any-site grants never count. */
  hasExactOriginGrant(sessionId: string, url: string): boolean {
    const origin = browserOrigin(url);
    return validateExternalUrl(url).ok && origin !== null
      && (this.sessions.get(sessionId)?.has(origin) === true || sessionSiteOriginAllowed(sessionId, origin));
  }

  allow(sessionId: string, url: string, choice: BrowserSiteChoice): void {
    const origin = browserOrigin(url);
    if (!sessionId || origin === null || !validateExternalUrl(url).ok) throw new Error("Invalid browser site grant");
    const allowed = this.sessions.get(sessionId) ?? new Set<string>();
    allowed.add(choice === "any-site" ? "*" : origin);
    this.sessions.set(sessionId, allowed);
  }

  /** What lets this session's agent open the site right now: a grant for the site, for any site, or nothing. */
  granted(sessionId: string, url: string): BrowserSiteChoice | null {
    const origin = browserOrigin(url);
    if (origin === null) return null;
    const allowed = this.sessions.get(sessionId);
    if (allowed?.has("*") === true) return "any-site";
    return allowed?.has(origin) === true || sessionSiteOriginAllowed(sessionId, origin) ? "this-site" : null;
  }

  /**
   * The user takes back the agent's access to a site. Whatever allowed it goes: the site's own grant, a web_fetch conversation
   * allow for the same origin, and the any-site grant when that is what allowed it, since the site would stay open to the agent otherwise. The next request for the
   * site asks again, exactly as a first request does.
   */
  revoke(sessionId: string, url: string): boolean {
    const origin = browserOrigin(url);
    if (origin === null) return false;
    const allowed = this.sessions.get(sessionId);
    const removed = allowed ? [allowed.delete(origin), allowed.delete("*")].some(Boolean) : false;
    if (allowed && allowed.size === 0) this.sessions.delete(sessionId);
    const fetchAllow = revokeSessionSiteOrigin(sessionId, origin);
    if (removed && !fetchAllow) this.notifyRevoked(sessionId, origin);
    return removed || fetchAllow;
  }

  clear(sessionId: string): boolean {
    const removed = this.sessions.delete(sessionId);
    if (removed) this.notifyRevoked(sessionId, "*");
    return removed;
  }

  clearMatching(matches: (sessionId: string) => boolean): boolean {
    let cleared = false;
    for (const sessionId of this.sessions.keys()) if (matches(sessionId)) cleared = this.clear(sessionId) || cleared;
    return cleared;
  }
}
