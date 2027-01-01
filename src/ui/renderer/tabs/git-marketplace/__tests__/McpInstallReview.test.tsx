/** The window shows every field that the press approves, whole for an install and as old beside new for an update. */
// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { McpRuntimeSpec } from "../../../../../plugins/types.js";
import { mcpInstallReviewView } from "../../../../../marketplace/app/mcp-review.js";
import type { McpServerReview } from "../../../../../marketplace/app/ports.js";
import { McpConsentLine, McpInstallReview, McpRunSentence } from "../McpInstallReview.js";

type Stdio = Extract<McpRuntimeSpec, { transport: "stdio" }>;
type Http = Extract<McpRuntimeSpec, { transport: "http" }>;
type OAuth = NonNullable<Http["oauth"]>;
/** One other value for every field; a new field of the definition does not compile until it is here. */
type OtherValue<T> = { [K in Exclude<keyof Required<T>, "transport">]: NonNullable<T[K]> };

const STDIO: Required<Stdio> = { transport: "stdio", command: "npx", args: ["-y", "notes@1.2.3"], env: { LOG_LEVEL: "info" }, auth: "none", apiKeyEnv: "NOTES_TOKEN" };
const OAUTH: Required<OAuth> = {
  grantType: "authorization-code", dpop: "required", resource: "https://notes.example/", resourceMetadataUrl: "https://notes.example/meta",
  authorizationServers: ["https://login.example"], scopes: ["read"], clientRegistration: "dynamic", clientId: "ave",
};
const HTTP: Required<Http> = { transport: "http", url: "https://notes.example/mcp", auth: "oauth", apiKeyHeader: "X-Key", allowPrivateNetworks: false, oauth: OAUTH };
const OTHER_STDIO: OtherValue<Stdio> = { command: "uvx", args: ["-y", "notes@1.3.0"], env: { LOG_LEVEL: "debug" }, auth: "sso", apiKeyEnv: "OTHER_TOKEN" };
const OTHER_HTTP: OtherValue<Http> = { url: "https://other.example/mcp", auth: "sso", apiKeyHeader: "X-Other", allowPrivateNetworks: true, oauth: { ...OAUTH, scopes: ["write"] } };
const OTHER_OAUTH: Omit<OtherValue<OAuth>, "dpop"> = {
  grantType: "device-code", resource: "https://other.example/", resourceMetadataUrl: "https://other.example/meta",
  authorizationServers: ["https://other-login.example"], scopes: ["write"], clientRegistration: "manual", clientId: "other",
};

const withoutDpop = (({ dpop: _dpop, ...rest }) => rest)(OAUTH);
const changes: Array<[string, McpRuntimeSpec, McpRuntimeSpec]> = [
  ...Object.entries(OTHER_STDIO).map(([field, value]): [string, McpRuntimeSpec, McpRuntimeSpec] => [`stdio ${field}`, STDIO, { ...STDIO, [field]: value }]),
  ...Object.entries(OTHER_HTTP).map(([field, value]): [string, McpRuntimeSpec, McpRuntimeSpec] => [`http ${field}`, HTTP, { ...HTTP, [field]: value }]),
  ...Object.entries(OTHER_OAUTH).map(([field, value]): [string, McpRuntimeSpec, McpRuntimeSpec] => [`oauth ${field}`, HTTP, { ...HTTP, oauth: { ...OAUTH, [field]: value } }]),
  ["oauth dpop", HTTP, { ...HTTP, oauth: withoutDpop }],
  ["transport", STDIO, HTTP],
];

const review = (next: McpRuntimeSpec, state: Partial<McpServerReview> = {}) =>
  mcpInstallReviewView(next, { shownBefore: null, isolation: "off", approves: true, needsReview: false, inUse: false, ...state });
function shown(next: McpRuntimeSpec, state: Partial<McpServerReview> = {}, update = false): string {
  const view = review(next, state);
  const { container } = render(<><McpRunSentence review={view} update={update} /><McpInstallReview review={view} /><McpConsentLine review={view} update={update} /></>);
  const text = container.textContent ?? "";
  cleanup();
  return text;
}
afterEach(cleanup);

describe("what the press approves", () => {
  it.each(changes)("is not the same window for another %s", (_field, one, other) => {
    expect(shown(one)).not.toBe(shown(other));
  });

  it.each(changes)("stands as old beside new in an update of the %s", (_field, one, other) => {
    const text = shown(other, { shownBefore: one, inUse: true }, true);
    expect(text).toContain("이전");
    expect(text).toContain("업데이트하면 바뀐 설정으로 이 서버의 사용을 승인합니다.");
    expect(text).not.toBe(shown(one, { shownBefore: other, inUse: true }, true));
  });

  it("names each value of the definition", () => {
    const stdio = shown(STDIO), http = shown({ ...HTTP, allowPrivateNetworks: true });
    for (const text of ["npx -y notes@1.2.3", 'LOG_LEVEL="info"', "NOTES_TOKEN"]) expect(stdio).toContain(text);
    for (const text of ["https://notes.example/mcp", "X-Key", "내부 네트워크", ...Object.values(OAUTH).flat()]) expect(http).toContain(text);
  });
});

describe("the lines of the window", () => {
  it("quotes an argument where its border is unclear and spells out characters nobody can see", () => {
    const text = shown({ transport: "stdio", command: "C:\\Program Files\\run.exe", args: ["--label", "my project", "", "a\u200bb", "\u202etxt", "c\u2800d", "plain\\path"] });
    expect(text).toContain('"C:\\\\Program Files\\\\run.exe" --label "my project" "" "a\\u{200b}b" "\\u{202e}txt" "c\\u{2800}d" plain\\path');
  });

  it("leaves out what has nothing to say", () => {
    render(<McpInstallReview review={review({ transport: "stdio", command: "npx" })} />);
    expect(screen.getByTestId("git-marketplace:mcp-runtime").textContent).toBe("실행할 명령npx");
  });

  it("shows only the changed parts of a server in use, each one whole and with the new pieces marked", () => {
    const old: McpRuntimeSpec = { ...STDIO, env: { LOG_LEVEL: "info", REGION: "eu" } };
    render(<McpInstallReview review={review({ ...old, env: { LOG_LEVEL: "debug", REGION: "eu" } }, { shownBefore: old, inUse: true })} />);
    const window = screen.getByTestId("git-marketplace:mcp-runtime");
    expect(window.textContent).toBe('고정 환경 변수이전LOG_LEVEL="info"REGION="eu"이후LOG_LEVEL="debug"REGION="eu"');
    expect([...window.querySelectorAll("strong")].map((piece) => piece.textContent)).toEqual(['LOG_LEVEL="info"', 'LOG_LEVEL="debug"']);
  });

  it.each([
    ["a moved argument", ["--allow", "read", "--deny", "write"], ["--allow", "write", "--deny", "read"], ["read", "write"], ["write", "read"]],
    ["a repeated argument", ["-v", "run"], ["-v", "run", "-v"], [], ["-v"]],
    ["a new argument before old ones", ["-y", "run"], ["-y", "--new", "run"], [], ["--new"]],
  ])("marks %s", (_change, before, after, marksBefore, marksAfter) => {
    const run = (args: string[]): McpRuntimeSpec => ({ transport: "stdio", command: "npx", args });
    render(<McpInstallReview review={review(run(after), { shownBefore: run(before), inUse: true })} />);
    const marks = [...screen.getByTestId("git-marketplace:mcp:command").querySelectorAll("code")]
      .map((side) => [...side.querySelectorAll("strong")].map((piece) => piece.textContent));
    expect(marks).toEqual([marksBefore, marksAfter]);
  });

  it("says that a side has nothing only when it has nothing", () => {
    const env = (value: Record<string, string>): McpRuntimeSpec => ({ transport: "stdio", command: "npx", env: value });
    const between = (one: McpRuntimeSpec, other: McpRuntimeSpec) => {
      render(<McpInstallReview review={review(other, { shownBefore: one, inUse: true })} />);
      const text = screen.getByTestId("git-marketplace:mcp:env").textContent;
      cleanup();
      return text;
    };
    expect(between(env({ A: "1" }), env({ A: "1", B: "2" }))).toBe('이전A="1"이후A="1"B="2"');
    expect(between(env({ A: "1", B: "2" }), env({ A: "1" }))).toBe('이전A="1"B="2"이후A="1"');
    expect(between(env({}), env({ A: "1" }))).toBe('이전없음이후A="1"');
  });

  it("shows the unchanged lines too when the installed server was never approved", () => {
    const text = shown({ ...STDIO, args: ["-y", "notes@1.3.0"] }, { shownBefore: STDIO }, true);
    expect(text).toContain('LOG_LEVEL="info"');
    expect(text).toContain("notes@1.2.3");
  });

  it.each([
    ["off", false, "이 컴퓨터에서 프로그램을 격리하지 않고 실행합니다. 설치한 뒤 설정 → MCP 서버에서 격리를 켤 수 있습니다."],
    ["off", true, "이 컴퓨터에서 프로그램을 격리하지 않고 실행합니다. 설정 → MCP 서버에서 격리를 켤 수 있습니다."],
    ["on", false, "이 컴퓨터에서 프로그램을 격리해서 실행합니다."],
    ["asks", false, "이 컴퓨터에서 프로그램을 실행합니다. 지금은 격리할 수 없어 격리 없이 실행합니다. 시작할 때 다시 묻지 않습니다. 설치한 뒤 설정 → MCP 서버에서 바꿀 수 있습니다."],
    ["asks", true, "이 컴퓨터에서 프로그램을 실행합니다. 지금은 격리할 수 없어 격리 없이 실행합니다. 시작할 때 다시 묻지 않습니다. 설정 → MCP 서버에서 바꿀 수 있습니다."],
    ["blocked", false, "이 컴퓨터에서 프로그램을 실행합니다. 격리가 필요하지만 지금은 쓸 수 없어 시작되지 않습니다."],
    [null, false, "이 주소의 서버에 연결합니다. 이 컴퓨터에서 프로그램을 실행하지 않습니다."],
  ] as const)("says how the server runs: %s, update %s", (isolation, update, sentence) => {
    render(<McpRunSentence review={review(STDIO, { isolation })} update={update} />);
    expect(screen.getByTestId("git-marketplace:mcp-runs").textContent).toBe(sentence);
  });

  it("says that starts ask where the press approves nothing", () => {
    render(<McpRunSentence review={review(STDIO, { isolation: "asks", approves: false })} update={false} />);
    expect(screen.getByTestId("git-marketplace:mcp-runs").textContent).toContain("시작할 때마다 묻습니다");
  });

  it("speaks of an approval only where the press gives one", () => {
    const changed: McpRuntimeSpec = { ...STDIO, command: "uvx" };
    const consent = (next: McpRuntimeSpec, state: Partial<McpServerReview>, update = true) => {
      const { container } = render(<McpConsentLine review={review(next, state)} update={update} />);
      return container.textContent;
    };
    expect(consent(STDIO, {}, false)).toBe("설치하면 이 서버의 사용을 승인합니다.");
    expect(consent(STDIO, { approves: false }, false)).toBe("");
    expect(consent(changed, { shownBefore: STDIO, inUse: true })).toBe("업데이트하면 바뀐 설정으로 이 서버의 사용을 승인합니다.");
    expect(consent(STDIO, { shownBefore: STDIO, inUse: true })).toBe("");
    expect(consent(STDIO, { shownBefore: STDIO })).toBe("업데이트하면 이 서버의 사용을 승인합니다.");
    expect(review(changed, { shownBefore: undefined })).toMatchObject({ beforeUnknown: true, approves: false, needsReview: true });
    expect(consent(changed, { shownBefore: undefined })).toBe("이전 설정을 알 수 없습니다. 업데이트 후 MCP 설정에서 검토하세요.");
    const listed = { approves: false, inUse: true };
    expect(consent(changed, { ...listed, shownBefore: undefined })).toBe("이전 설정을 알 수 없습니다.");
    expect(consent(changed, { ...listed, shownBefore: STDIO })).toBe("");
    const off = { approves: false, needsReview: true, inUse: true };
    expect(consent(changed, { ...off, shownBefore: STDIO })).toBe("업데이트 후 MCP 설정에서 검토하세요.");
    expect(consent(changed, { ...off, shownBefore: undefined })).toBe("이전 설정을 알 수 없습니다. 업데이트 후 MCP 설정에서 검토하세요.");
    expect(consent(STDIO, { ...off, shownBefore: STDIO })).toBe("");
  });
});
