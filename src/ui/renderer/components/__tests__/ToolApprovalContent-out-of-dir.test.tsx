// @vitest-environment jsdom
/** Path grants share the common approval frame; only evidence and the allow-always pattern vary by kind. */
import "../../../../../test/renderer/setup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ToolApprovalContent } from "../ToolApprovalContent.js";
import type { ApprovalRequest } from "../../types.js";
import { TEST_IDS } from "../../../../shared/test-ids.js";
import { ApprovalSurfaceProvider, type ApprovalSurfaceContextValue } from "../../hooks/use-approval.js";
import { loadLocaleMessages } from "../../../../i18n/messages/index.js";
import { setLocale } from "../../../../i18n/runtime.js";

const TARGET = "C:\\ProgramData\\ave\\config.json";
const PARENT = "C:\\ProgramData\\ave";

function makeRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: "req-ood-1",
    category: "tool",
    kind: "out-of-allowed-dir",
    toolName: "read_file",
    toolCategory: "read",
    args: {},
    reason: "outside allowed directories",
    createdAt: 0,
    requireExplicit: false,
    outOfAllowedDir: {
      candidatePath: TARGET,
      suggestedParent: PARENT,
      currentAllowed: ["C:\\work"],
      adjacencyWarnings: [],
    },
    ...overrides,
  } as ApprovalRequest;
}

function renderCard(
  request = makeRequest(),
  extraProps: Partial<Parameters<typeof ToolApprovalContent>[0]> = {},
) {
  const onDecide = vi.fn();
  const record = vi.fn().mockResolvedValue({ ok: true });
  vi.stubGlobal("ave", { userApproval: { record } });
  const view = render(
    <ToolApprovalContent conversationLabel="conversation" open request={request} onDecide={onDecide} {...extraProps} />,
  );
  return { onDecide, record, view };
}

const panel = () => screen.getByTestId("tool-approval-panel");
const targetLine = () => screen.getByTestId("approval-decision-target").textContent ?? "";

afterEach(() => {
  vi.unstubAllGlobals();
  setLocale("ko");
});

describe("ToolApprovalContent out-of-allowed-dir — one frame, one decision row", () => {
  it("renders the shared frame: identity, headline, expander, and the generic buttons", () => {
    renderCard();
    expect(screen.getByTestId("approval-tool-identity").textContent).toContain("read_file");
    expect(screen.getByTestId("approval-impact-summary").textContent)
      .toContain("프로젝트 밖의 폴더에서 파일을 읽으려고 합니다.");
    // The sentence names no tool: the tool's id stays behind the details.
    expect(screen.getByTestId("approval-impact-summary").textContent).not.toContain("read_file");
    expect(screen.getByTestId(TEST_IDS.approvalReviewDetails)).toBeTruthy();
    expect(screen.getByTestId(TEST_IDS.denyButton)).toHaveTextContent("거부");
    // A folder card's one lasting allow is its parent folder, so the middle button names it.
    expect(screen.getByTestId(TEST_IDS.allowSessionButton)).toHaveTextContent("이 폴더를 항상 허용");
    expect(screen.getByTestId(TEST_IDS.approveButton)).toHaveTextContent("한 번만 허용");
    expect(screen.getByTestId("approval-decision-bar")).toHaveAttribute("data-approval-variant", "path-grant");
  });

  it.each([['ko', '쓰려고'], ['en', 'writes a file']] as const)("describes an outside write as a write in %s", async (locale, action) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    renderCard(makeRequest({ toolName: "write_file", toolCategory: "write", args: { path: TARGET, content: "approved" } }));
    const summary = screen.getByTestId("approval-impact-summary");
    expect(summary).toHaveTextContent(action);
    expect(summary).toHaveTextContent(locale === "ko" ? "프로젝트 밖의 폴더" : "outside the project");
    expect(summary).not.toHaveTextContent(locale === "ko" ? "읽으려" : "reads a file");
    expect(summary).not.toHaveTextContent("write_file");
  });

  // A shell the read-only classifier could not prove is not thereby a write: `ls … 2>&1` and `awk` only read. The card says what is known.
  it.each([['ko', '읽기만 하는지 확인할 수 없습니다'], ['en', 'cannot confirm']] as const)("does not call an unproven shell command a write in %s", async (locale, unproven) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    renderCard(makeRequest({ toolName: "bash", toolCategory: "shell", args: { command: "ls -la /Users/me/Downloads 2>&1 | head -20" } }));
    const summary = screen.getByTestId("approval-impact-summary");
    expect(summary).toHaveTextContent(unproven);
    expect(summary).not.toHaveTextContent(locale === "ko" ? "쓰기" : "write");
  });

  // The title says "delete", "move", "copy" or "unpack"; the sentence under it must say the same act, and for a transfer
  // which side lies outside. The host names the paths it found outside; an older request names only the one it asks about.
  const INSIDE = "C:\\work\\config.json";
  const ELSEWHERE = "D:\\backup\\config.json";
  const transfer = (sourcePath: string, destinationPath: string, overwrite = false) =>
    ({ kind: "key", key: "k", scope: { kind: "transfer", sourcePath, destinationPath, overwrite } }) as ApprovalRequest["approvalMemory"];
  const asking = (outsidePaths?: readonly string[]) =>
    ({ candidatePath: TARGET, suggestedParent: PARENT, currentAllowed: ["C:\\work"], adjacencyWarnings: [], ...(outsidePaths ? { outsidePaths } : {}) });
  it.each([
    ["delete_file", undefined, undefined, "프로젝트 밖의 파일을 삭제하려고 합니다.", "This deletes a file outside the project."],
    ["write_file", undefined, undefined, "프로젝트 밖의 폴더에 파일을 쓰려고 합니다.", "This writes a file to a folder outside the project."],
    ["move_file", transfer(TARGET, INSIDE), [TARGET], "프로젝트 밖의 파일을 옮기려고 합니다.", "This moves a file that is outside the project."],
    ["move_file", transfer(INSIDE, TARGET), [TARGET], "파일을 프로젝트 밖으로 옮기려고 합니다.", "This moves a file to outside the project."],
    ["move_file", transfer(TARGET, ELSEWHERE), [TARGET, ELSEWHERE], "프로젝트 밖의 파일을 프로젝트 밖의 다른 곳으로 옮기려고 합니다.", "This moves a file from one place outside the project to another."],
    // The host named only the path it asks about: the sentence says no more than that path.
    ["move_file", transfer(TARGET, ELSEWHERE), undefined, "프로젝트 밖의 파일을 옮기려고 합니다.", "This moves a file that is outside the project."],
    // No side can be told: the paths are spelled otherwise, or the request carries no transfer.
    ["move_file", transfer(INSIDE, ELSEWHERE), ["E:\\other.json"], "파일을 옮기려고 하며, 경로 중 하나가 프로젝트 밖에 있습니다.", "This moves a file, and a path lies outside the project."],
    ["move_file", undefined, undefined, "파일을 옮기려고 하며, 경로 중 하나가 프로젝트 밖에 있습니다.", "This moves a file, and a path lies outside the project."],
    ["copy_path", transfer(TARGET, INSIDE), [TARGET], "프로젝트 밖의 파일이나 폴더를 복사하려고 합니다.", "This copies a file or folder that is outside the project."],
    ["copy_path", transfer(INSIDE, TARGET), [TARGET], "파일이나 폴더를 프로젝트 밖으로 복사하려고 합니다.", "This copies a file or folder to outside the project."],
    ["copy_path", transfer(TARGET, ELSEWHERE), [TARGET, ELSEWHERE], "프로젝트 밖의 파일이나 폴더를 프로젝트 밖의 다른 곳으로 복사하려고 합니다.", "This copies a file or folder from one place outside the project to another."],
    ["copy_path", undefined, undefined, "파일이나 폴더를 복사하려고 하며, 경로 중 하나가 프로젝트 밖에 있습니다.", "This copies a file or folder, and a path lies outside the project."],
    ["extract_archive", transfer(TARGET, INSIDE), [TARGET], "프로젝트 밖의 압축 파일을 풀려고 합니다.", "This unpacks an archive that is outside the project."],
    ["extract_archive", transfer(INSIDE, TARGET), [TARGET], "압축 파일을 프로젝트 밖에 풀려고 합니다.", "This unpacks an archive to outside the project."],
    ["extract_archive", transfer(TARGET, ELSEWHERE), [TARGET, ELSEWHERE], "프로젝트 밖의 압축 파일을 프로젝트 밖의 다른 곳에 풀려고 합니다.", "This unpacks an archive from one place outside the project to another."],
    ["extract_archive", undefined, undefined, "압축 파일을 풀려고 하며, 경로 중 하나가 프로젝트 밖에 있습니다.", "This unpacks an archive, and a path lies outside the project."],
  ] as const)("names the act of %s on a path outside the project (%#)", async (toolName, approvalMemory, outsidePaths, ko, en) => {
    const request = makeRequest({ toolName, toolCategory: "write", source: "builtin", outOfAllowedDir: asking(outsidePaths), ...(approvalMemory ? { approvalMemory } : {}) });
    const { view } = renderCard(request);
    expect(screen.getByTestId("approval-impact-summary")).toHaveTextContent(ko);
    view.unmount();
    await loadLocaleMessages("en");
    act(() => setLocale("en"));
    renderCard(request);
    expect(screen.getByTestId("approval-impact-summary")).toHaveTextContent(en);
  });

  // A move asked to replace what is at its destination says so on the card; the flag alone stands only in the full input.
  it.each([
    ["a move that may replace", "move_file", "builtin", transfer(TARGET, INSIDE, true), {}, true],
    ["a move that may replace, known from its input alone", "move_file", "builtin", undefined, { overwrite: true }, true],
    ["a plain move", "move_file", "builtin", transfer(TARGET, INSIDE), {}, false],
    ["a copy, which refuses an existing destination", "copy_path", "builtin", transfer(TARGET, INSIDE), {}, false],
    ["an extension's tool of the same name", "move_file", "plugin", undefined, { overwrite: true }, false],
  ] as const)("says that an existing file is replaced for %s", async (_name, toolName, source, approvalMemory, args, says) => {
    const request = makeRequest({ toolName, toolCategory: "write", source, args, ...(approvalMemory ? { approvalMemory } : {}) });
    const { view } = renderCard(request);
    expect(screen.queryByTestId("approval-replaces-file")?.textContent ?? null).toBe(says ? "기존 파일이 있으면 덮어씁니다." : null);
    view.unmount();
    await loadLocaleMessages("en");
    act(() => setLocale("en"));
    renderCard(request);
    expect(screen.queryByTestId("approval-replaces-file")?.textContent ?? null).toBe(says ? "Replaces the file if one is there." : null);
  });

  it("says it on an ordinary card of a move inside the project too", () => {
    renderCard(makeRequest({ kind: "tool", outOfAllowedDir: undefined, toolName: "move_file", toolCategory: "write", source: "builtin",
      reason: "file change", args: { sourcePath: "a.md", destinationPath: "b.md", overwrite: true }, approvalMemory: transfer("C:\\work\\a.md", "C:\\work\\b.md", true) }));
    expect(screen.getByTestId("approval-replaces-file")).toHaveTextContent("기존 파일이 있으면 덮어씁니다.");
    expect(screen.getByTestId("approval-impact-summary")).toContainElement(screen.getByTestId("approval-replaces-file"));
  });

  it("leaves an extension's tool named like a builtin with the general sentence", () => {
    renderCard(makeRequest({ toolName: "delete_file", toolCategory: "write", source: "plugin" }));
    expect(screen.getByTestId("approval-impact-summary")).toHaveTextContent("프로젝트 밖의 폴더에 파일을 쓰려고 합니다.");
  });

  it("keeps what will be granted on screen as the selection moves", () => {
    renderCard();
    // Fail-closed default selection is Reject, which grants nothing.
    expect(targetLine()).toContain("거부");
    fireEvent.focus(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(targetLine()).toContain(PARENT);
    fireEvent.focus(screen.getByTestId(TEST_IDS.approveButton));
    expect(targetLine()).toContain(TARGET);
  });

  // The line under the headline states what each choice would do; before any choice it must not read as a verdict.
  it.each([
    ["ko", "거부하면: 도구가 이 경로에 접근하지 못합니다.", `이 폴더를 허용하면: ${PARENT}`, `한 번만 허용하면: ${TARGET}`],
    ["en", "If denied: the tool gets no access to this path.", `If you allow this folder: ${PARENT}`, `If you allow once: ${TARGET}`],
  ] as const)("words each choice as a condition in %s", async (locale, denied, folder, once) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    renderCard(makeRequest({ toolName: "write_file", toolCategory: "write" }));
    expect(targetLine()).toBe(denied);
    expect(targetLine()).not.toMatch(/Access will be denied|접근을 거부합니다/u);
    fireEvent.focus(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(targetLine()).toBe(folder);
    fireEvent.focus(screen.getByTestId(TEST_IDS.approveButton));
    expect(targetLine()).toBe(once);
  });

  it("shows the folder row and its project hint only when the host offers a folder grant", () => {
    const offered = renderCard();
    expect(screen.getByTestId("approval-path-grant-parent")).toHaveTextContent(PARENT);
    expect(screen.getByTestId("approval-folder-project-hint")).toBeInTheDocument();
    offered.view.unmount();
    renderCard(makeRequest({ allowedChoices: ["allow-once", "deny-once"] }));
    expect(screen.getByTestId("approval-path-grant-candidate")).toHaveTextContent(TARGET);
    expect(screen.queryByTestId("approval-path-grant-parent")).toBeNull();
    expect(screen.queryByTestId("approval-folder-project-hint")).toBeNull();
  });

  it("drops the always-allow hint when only a session folder grant is offered", () => {
    renderCard(makeRequest({ allowedChoices: ["allow-once", "allow-session", "deny-once"] }));
    expect(screen.getByTestId("approval-path-grant-parent")).toHaveTextContent(PARENT);
    expect(screen.queryByTestId("approval-folder-project-hint")).toBeNull();
  });

  it("allow-always carries the host-resolved parent pattern and never writes the exact-args record", async () => {
    const { onDecide, record } = renderCard();
    await act(async () => {
      fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    });
    expect(onDecide).toHaveBeenCalledWith("allow-always", PARENT);
    expect(record).not.toHaveBeenCalled();
  });

  it("answers allow-always once with a localized notice while boot refuses the home folder", async () => {
    const notice = vi.fn();
    const onDecide = vi.fn();
    vi.stubGlobal("ave", { userApproval: { record: vi.fn() } });
    render(
      <ApprovalSurfaceProvider value={{ notice } as unknown as ApprovalSurfaceContextValue}>
        <ToolApprovalContent conversationLabel="conversation" open request={makeRequest({ homeFolderRefused: true })} onDecide={onDecide} />
      </ApprovalSurfaceProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId(TEST_IDS.allowSessionButton));
    });
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith("allow-once", undefined);
    expect(notice).toHaveBeenCalledWith(expect.stringContaining("이번 한 번만 허용했습니다"));
  });

  it("allow-once and deny stay narrow: no pattern, no record", async () => {
    const { onDecide, record } = renderCard();
    await act(async () => {
      fireEvent.click(screen.getByTestId(TEST_IDS.approveButton));
    });
    expect(onDecide).toHaveBeenCalledWith("allow-once", undefined);
    fireEvent.click(screen.getByTestId(TEST_IDS.denyButton));
    expect(onDecide).toHaveBeenCalledWith("deny-once");
    expect(record).not.toHaveBeenCalled();
  });

  it("shows both grant paths in the shared review expander", () => {
    renderCard();
    const details = screen.getByTestId("approval-path-grant-evidence");
    expect(details.textContent).toContain(TARGET);
    expect(details.textContent).toContain(PARENT);
  });

  it.each([
    ["ko", "항상 허용하면 이 폴더가 프로젝트에 추가됩니다.", "다시 묻지 않습니다", "필수 검사는 계속 적용됩니다"],
    ["en", "Always allow adds this folder to the project.", "without asking", "mandatory checks still apply"],
  ] as const)("explains the lasting project write grant in %s", async (locale, addition, futureWrites, floors) => {
    await loadLocaleMessages(locale);
    setLocale(locale);
    renderCard();
    const hint = screen.getByTestId("approval-folder-project-hint");
    expect(hint).toHaveTextContent(addition);
    expect(hint).toHaveTextContent(futureWrites);
    expect(hint).toHaveTextContent(floors);
  });

  it("shows the adjacency warning only while the widening decision is selected", () => {
    renderCard(makeRequest({
      outOfAllowedDir: {
        candidatePath: TARGET,
        suggestedParent: PARENT,
        currentAllowed: [],
        adjacencyWarnings: ["path contains '.git' segment"],
      },
    }));
    expect(screen.queryByTestId("approval-adjacency-warning")).toBeNull();
    fireEvent.focus(screen.getByTestId(TEST_IDS.allowSessionButton));
    expect(screen.getByTestId("approval-adjacency-warning").textContent).toContain(".git");
    fireEvent.focus(screen.getByTestId(TEST_IDS.approveButton));
    expect(screen.queryByTestId("approval-adjacency-warning")).toBeNull();
  });

  it("keeps Always allow visible but disabled when the host resolved no parent", () => {
    renderCard(makeRequest({
      outOfAllowedDir: {
        candidatePath: TARGET,
        suggestedParent: null,
        currentAllowed: [],
        adjacencyWarnings: [],
      },
    }));
    const always = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(always).toBeDisabled();
    expect(always).toHaveAttribute("title", "지속 허용할 안전한 검토 상위 폴더가 없습니다.");
    expect(screen.getByTestId("allow-always-unavailable-reason"))
      .toHaveTextContent("지속 허용할 안전한 검토 상위 폴더가 없습니다.");
    expect(screen.queryByTestId("approval-folder-project-hint")).toBeNull();
    expect(screen.getByTestId(TEST_IDS.denyButton)).toBeEnabled();
  });

  it("keeps host-forbidden persistence visible but disabled", () => {
    renderCard(makeRequest({ allowedChoices: ["allow-once", "deny-once"] }));
    const always = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(always).toBeDisabled();
    expect(always).toHaveAttribute("title", "이 요청은 기억할 수 없어 한 번씩만 허용할 수 있습니다.");
    expect(screen.getByTestId("allow-always-unavailable-reason"))
      .toHaveTextContent("이 요청은 기억할 수 없어 한 번씩만 허용할 수 있습니다.");
  });

  it("a proposed choice fills the form without deciding", async () => {
    const { onDecide } = renderCard(makeRequest(), { proposedChoice: "allow-always" });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    const always = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(always.dataset.proposed).toBe("true");
    expect(document.activeElement).toBe(always);
    expect(targetLine()).toContain(PARENT);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("a proposed session choice selects the session folder without deciding", async () => {
    const { onDecide } = renderCard(makeRequest(), { proposedChoice: "allow-session" });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    const session = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(session).toHaveTextContent("이번 대화");
    expect(document.activeElement).toBe(session);
    expect(targetLine()).toContain(PARENT);
    expect(onDecide).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(session); });
    expect(onDecide).toHaveBeenCalledWith("allow-session", PARENT);
  });

  it("offers a host-authorized session folder when persistent allow is withheld", async () => {
    const { onDecide } = renderCard(makeRequest({ allowedChoices: ["allow-once", "allow-session", "deny-once"] }));
    const session = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(session).toBeEnabled();
    expect(session).toHaveTextContent("이번 대화");
    fireEvent.focus(session);
    expect(targetLine()).toContain(PARENT);
    await act(async () => { fireEvent.click(session); });
    expect(onDecide).toHaveBeenCalledWith("allow-session", PARENT);
  });

  it("offers the conversation, and nothing that lasts longer, for a file in an always-allowed folder, and saves no record", async () => {
    const { onDecide, record } = renderCard(makeRequest({ kind: "tool", outOfAllowedDir: undefined, toolName: "write_file", toolCategory: "write", sessionId: "session",
      requireExplicit: true, persistentAllowAllowed: false, exactRecordAllowed: false, allowedChoices: ["allow-once", "allow-session", "deny-once"] }));
    const session = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(session).toBeEnabled();
    expect(session).toHaveTextContent("이번 대화");
    await act(async () => { fireEvent.click(session); });
    expect(onDecide).toHaveBeenCalledWith("allow-session", undefined);
    expect(record).not.toHaveBeenCalled();
  });

  it("ignores a proposal for a decision this request does not offer", async () => {
    renderCard(
      makeRequest({ allowedChoices: ["allow-once", "deny-once"] }),
      { proposedChoice: "allow-always" },
    );
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    const always = screen.getByTestId(TEST_IDS.allowSessionButton);
    expect(always).toBeDisabled();
    expect(always).not.toHaveAttribute("data-proposed");
    expect(screen.getByTestId(TEST_IDS.denyButton).tabIndex).toBe(0);
  });

  it("Escape denies, unless the request requires an explicit choice", () => {
    const { onDecide } = renderCard();
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(onDecide).toHaveBeenCalledWith("deny-once");

    const explicit = renderCard(makeRequest({ id: "req-ood-2", requireExplicit: true }));
    fireEvent.keyDown(screen.getAllByTestId("tool-approval-panel")[1]!, { key: "Escape" });
    expect(explicit.onDecide).not.toHaveBeenCalled();
  });

  it("locks every decision while an exact reject is being managed in Settings", () => {
    const { onDecide } = renderCard(makeRequest(), { interactionLocked: true });
    expect(screen.getByTestId(TEST_IDS.denyButton)).toBeDisabled();
    expect(screen.getByTestId(TEST_IDS.allowSessionButton)).toBeDisabled();
    expect(screen.getByTestId(TEST_IDS.approveButton)).toBeDisabled();
    expect(screen.getByTestId("approval-decision-locked")).toBeTruthy();
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(onDecide).not.toHaveBeenCalled();
  });
});
