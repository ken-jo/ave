import { describe, expect, it } from "vitest";
import { ADDRESS_SEARCH_ENGINE_IDS, ADDRESS_SEARCH_ENGINES, browserAddressForDisplay, isAddressSearchEngine, resolveAddressBarInput } from "../browser-address.js";

describe("resolveAddressBarInput", () => {
  it.each([
    ["example.com/a", "https://example.com/a"],
    ["  https://example.com/docs  ", "https://example.com/docs"],
    ["http://example.com/", "http://example.com/"],
    ["sub.example.co.kr?x=1", "https://sub.example.co.kr/?x=1"],
  ])("opens %s as the address %s", (input, url) => {
    expect(resolveAddressBarInput(input, "google")).toEqual({ kind: "url", url });
  });

  it.each([
    ["localhost:3000", "http://localhost:3000/"],
    ["localhost", "http://localhost/"],
    ["LOCALHOST:8080/path", "http://localhost:8080/path"],
    ["app.localhost:5173/x", "http://app.localhost:5173/x"],
    ["127.0.0.1:8080", "http://127.0.0.1:8080/"],
    ["192.168.0.10/admin", "http://192.168.0.10/admin"],
    ["[::1]:3000", "http://[::1]:3000/"],
  ])("opens the local or literal host %s over http as %s", (input, url) => {
    expect(resolveAddressBarInput(input, "google")).toEqual({ kind: "url", url });
  });

  it("keeps an explicit https scheme on a local host", () => {
    expect(resolveAddressBarInput("https://localhost:8443/", "google")).toEqual({ kind: "url", url: "https://localhost:8443/" });
  });

  it.each(["hello world", "hello", "what is 1.5?", "a..b", "notlocalhost", "site:example.com cats", "javascript: what is it"])("sends %s to the search engine", (input) => {
    expect(resolveAddressBarInput(input, "duckduckgo")).toEqual({
      kind: "search", query: input, url: `https://duckduckgo.com/?q=${encodeURIComponent(input)}`,
    });
  });

  it("encodes the query so it cannot add parameters or leave the search path", () => {
    const target = resolveAddressBarInput("a&b=c #d /../x", "google");
    expect(target?.url).toBe("https://www.google.com/search?q=a%26b%3Dc%20%23d%20%2F..%2Fx");
  });

  it.each(["https://hello world/", "ftp://example.com/", "file:///etc/passwd", "https://user:pass@example.com/", "javascript:alert(1)", "data:text/html,x", "file:/etc/passwd", "about:blank"])(
    "refuses the scheme-bearing text %s instead of searching for it", (input) => {
      expect(resolveAddressBarInput(input, "google")).toBeNull();
    });

  it("returns nothing for empty text", () => {
    expect(resolveAddressBarInput("   ", "google")).toBeNull();
  });

  it("offers only https search templates with one query slot", () => {
    for (const id of ADDRESS_SEARCH_ENGINE_IDS) {
      expect(ADDRESS_SEARCH_ENGINES[id]).toMatch(/^https:\/\/[a-z.]+\/[^%]*%s$/);
      expect(isAddressSearchEngine(id)).toBe(true);
    }
    expect(isAddressSearchEngine("toString")).toBe(false);
  });
});

describe("browserAddressForDisplay", () => {
  it("shows percent-encoded letters as the letters a person typed", () => {
    expect(browserAddressForDisplay("https://ko.wikipedia.org/wiki/%EC%84%B8%EC%A2%85%EB%8C%80%EC%99%95"))
      .toBe("https://ko.wikipedia.org/wiki/세종대왕");
    expect(browserAddressForDisplay("https://example.com/search?q=%ED%95%9C%EA%B8%80#%EC%9C%84"))
      .toBe("https://example.com/search?q=한글#위");
  });

  it("re-encodes to the same address, so submitting the shown text opens the same page", () => {
    const url = "https://ko.wikipedia.org/wiki/%EC%84%B8%EC%A2%85%EB%8C%80%EC%99%95?x=%2F%3F%26";
    expect(resolveAddressBarInput(browserAddressForDisplay(url), "google")).toEqual({ kind: "url", url });
  });

  it.each([
    ["reserved and ASCII escapes", "https://example.com/a%2Fb?x=%26%3D%25%20#%23"],
    ["malformed UTF-8", "https://example.com/%EC%84"],
    ["a lone continuation byte", "https://example.com/%80abc"],
    ["a right-to-left override", "https://example.com/%E2%80%AEgnp.exe"],
    ["a zero-width space", "https://example.com/a%E2%80%8Bb"],
    ["a no-break space", "https://example.com/a%C2%A0b"],
  ])("keeps %s escaped", (_label, url) => {
    expect(browserAddressForDisplay(url)).toBe(url);
  });

  it("never lets text before an @ make the address read as another site", () => {
    // U+FF0F (fullwidth solidus) decoded into the userinfo would read as google.com/secure on evil.example.
    expect(browserAddressForDisplay("https://google.com%EF%BC%8Fsecure@evil.example/")).toBe("https://evil.example/");
    expect(browserAddressForDisplay("https://user:pa%EC%84%B8ss@example.com/%EC%84%B8")).toBe("https://example.com/세");
  });

  // The same vectors as displayUrl's suite (display-safe-text.test.ts): the two functions must give the same text.
  it("decodes percent-encoded text and unreserved ASCII but keeps encoded reserved characters", () => {
    expect(browserAddressForDisplay("https://ko.wikipedia.org/wiki/%EC%84%B8%EC%A2%85%2Fa?q=%26b"))
      .toBe("https://ko.wikipedia.org/wiki/세종%2Fa?q=%26b");
    expect(browserAddressForDisplay("https://example.com/%41%7E?x=%3D#%EC%84%B8")).toBe("https://example.com/A~?x=%3D#세");
  });

  it("keeps an internationalized host in punycode", () => {
    expect(browserAddressForDisplay("https://exаmple.com/")).toBe("https://xn--exmple-4nf.com/");
  });

  it("omits user info, port kept", () => {
    expect(browserAddressForDisplay("https://u:p@example.com:8443/%41")).toBe("https://example.com:8443/A");
  });

  it("keeps escaped a raw character the parser encoded", () => {
    expect(browserAddressForDisplay(`https://a.example/${String.fromCodePoint(0x1f512)}x`)).toBe("https://a.example/%F0%9F%94%92x");
  });

  it("keeps malformed escapes and invalid UTF-8 as written", () => {
    expect(browserAddressForDisplay("https://example.com/%E0%A4%A")).toBe("https://example.com/%E0%A4%A");
    expect(browserAddressForDisplay("https://example.com/%FF%C0%80")).toBe("https://example.com/%FF%C0%80");
  });

  it("keeps the whole query and fragment", () => {
    const url = `https://api.example.com/v1/x?${"k=v&".repeat(20)}#frag`;
    expect(browserAddressForDisplay(url)).toBe(url);
  });

  it("shows an unparseable value as given, hidden characters spelled out", () => {
    expect(browserAddressForDisplay("not a url")).toBe("not a url");
    expect(browserAddressForDisplay(`bad ${String.fromCodePoint(0x202e)}url`)).toBe("bad ⟨U+202E⟩url");
  });

  it("formats other schemes the same way", () => {
    expect(browserAddressForDisplay("file:///tmp/%EC%84%B8%20x")).toBe("file:///tmp/세%20x");
    expect(browserAddressForDisplay("mailto:a@b.example")).toBe("mailto:a@b.example");
  });

  it("never decodes a lookalike of ASCII punctuation into a second address", () => {
    expect(browserAddressForDisplay("https://evil.example/login%EF%BC%9Fnext%EF%BC%9Dhttps:%EF%BC%8F%EF%BC%8Fbank.com"))
      .toBe("https://evil.example/login%EF%BC%9Fnext%EF%BC%9Dhttps:%EF%BC%8F%EF%BC%8Fbank.com");
  });

  it("never unescapes in the host", () => {
    expect(browserAddressForDisplay("https://xn--3e0b707e.example/")).toBe("https://xn--3e0b707e.example/");
  });

  it.each([
    ["U+3164 HANGUL FILLER", "%E3%85%A4"],
    ["U+034F COMBINING GRAPHEME JOINER", "%CD%8F"],
    ["U+FE0F VARIATION SELECTOR-16", "%EF%B8%8F"],
    ["U+180B MONGOLIAN FREE VARIATION SELECTOR", "%E1%A0%8B"],
    ["U+1F512 LOCK", "%F0%9F%94%92"],
    ["U+1F50F LOCK WITH INK PEN", "%F0%9F%94%8F"],
    ["U+202E RIGHT-TO-LEFT OVERRIDE", "%E2%80%AE"],
    ["U+200B ZERO WIDTH SPACE", "%E2%80%8B"],
    ["U+00A0 NO-BREAK SPACE", "%C2%A0"],
    ["U+3000 IDEOGRAPHIC SPACE", "%E3%80%80"],
    ["space", "%20"],
    ["U+FF0F FULLWIDTH SOLIDUS", "%EF%BC%8F"],
    ["U+2215 DIVISION SLASH", "%E2%88%95"],
    ["U+2044 FRACTION SLASH", "%E2%81%84"],
    ["U+2571 BOX DRAWINGS LIGHT DIAGONAL", "%E2%95%B1"],
    ["U+29F8 BIG SOLIDUS", "%E2%A7%B8"],
    ["U+FF20 FULLWIDTH COMMERCIAL AT", "%EF%BC%A0"],
    ["U+FF1F FULLWIDTH QUESTION MARK", "%EF%BC%9F"],
    ["U+FF03 FULLWIDTH NUMBER SIGN", "%EF%BC%83"],
    ["U+2024 ONE DOT LEADER", "%E2%80%A4"],
    ["U+2800 BRAILLE PATTERN BLANK", "%E2%A0%80"],
    ["U+1D159 MUSICAL SYMBOL NULL NOTEHEAD", "%F0%9D%85%99"],
    ["U+0338 COMBINING LONG SOLIDUS OVERLAY", "%CC%B8"],
    ["U+3002 IDEOGRAPHIC FULL STOP", "%E3%80%82"],
  ])("never unescapes %s in the path, query or fragment", (_name, escaped) => {
    for (const url of [`https://a.example/x${escaped}y`, `https://a.example/?q=${escaped}`, `https://a.example/#${escaped}`]) {
      expect(browserAddressForDisplay(url)).toBe(url);
    }
  });

  it("decodes the safe letters around an escape it keeps", () => {
    expect(browserAddressForDisplay("https://example.com/%ED%95%9C%E2%80%AE%EA%B8%80"))
      .toBe("https://example.com/한%E2%80%AE글");
  });

  it("leaves text that is not an address alone", () => {
    expect(browserAddressForDisplay("")).toBe("");
    expect(browserAddressForDisplay("about:blank")).toBe("about:blank");
  });
});
