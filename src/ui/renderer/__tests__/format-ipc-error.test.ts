import { describe, it, expect } from "vitest";
import {
  attachmentRejectionMessage,
  formatIpcError,
  invokeErrorCode,
  invokeErrorDetail,
} from "../format-ipc-error.js";
import { getLocale, setLocale, t } from "../../../i18n/runtime.js";
import { MCP_GOVERNANCE_UNAPPROVED_SERVER } from "../../../shared/mcp-error-code.js";
import { CHANNELS } from "../../../contract/app-contract.js";

describe("invoke error code allowlist", () => {
  it.each(["sandbox", "terminal", "host-allow-list", "mcp-other-refusal"])("keeps ordinary %s detail uncoded", (prefix) => {
    const message = `${prefix}: localized detail`;
    expect(invokeErrorCode(new Error(message))).toBeUndefined();
    expect(invokeErrorDetail(new Error(message))).toBeUndefined();
    expect(invokeErrorCode(new Error(`Error invoking remote method '${CHANNELS.mcp.configAdd}': Error: ${message}`))).toBeUndefined();
  });
  it("recognizes only the leading approved code", () => {
    expect(invokeErrorCode(new Error(`${MCP_GOVERNANCE_UNAPPROVED_SERVER}: detail`))).toBe(MCP_GOVERNANCE_UNAPPROVED_SERVER);
    expect(invokeErrorCode(new Error(`Error invoking remote method '${CHANNELS.mcp.configAdd}': Error: ${MCP_GOVERNANCE_UNAPPROVED_SERVER}: detail`))).toBe(MCP_GOVERNANCE_UNAPPROVED_SERVER);
    expect(invokeErrorCode(new Error(`detail: ${MCP_GOVERNANCE_UNAPPROVED_SERVER}`))).toBeUndefined();
    expect(invokeErrorCode({ message: MCP_GOVERNANCE_UNAPPROVED_SERVER })).toBeUndefined();
  });
  it.each([false, true])("preserves localized detail without the recognized code (wrapped: %s)", (wrapped) => {
    const detail = "승인이 필요합니다.\n서버 정책을 검토하세요.";
    const message = `${MCP_GOVERNANCE_UNAPPROVED_SERVER}: ${detail}`;
    expect(invokeErrorDetail(new Error(wrapped ? `Error invoking remote method '${CHANNELS.mcp.configAdd}': Error: ${message}` : message))).toBe(detail);
  });
});

describe("formatIpcError (SOT — #830)", () => {
  it.each([
    ["en", "plugin-start-awaiting-answer", "This extension is waiting for you to answer its start request."],
    ["ko", "plugin-start-awaiting-answer", "이 익스텐션의 시작 요청에 대한 답변을 기다리고 있습니다."],
    ["en", "subscription-runtime-unauthenticated", "The subscription runtime publisher could not be verified. Follow the official setup guide to verify or reinstall it, then check again."],
    ["ko", "subscription-runtime-unauthenticated", "구독 실행 환경의 배포자를 확인할 수 없습니다. 공식 설치 안내에 따라 서명을 확인하거나 다시 설치한 뒤 다시 확인하세요."],
    ["en", "subscription-runtime-release-metadata-unavailable", "The subscription runtime release could not be verified: on Linux, Ave checks Anthropic's signed release manifest from downloads.claude.ai, and that host could not be reached. Allow HTTPS access to downloads.claude.ai (directly or through the system proxy), then check again. Verification has no offline bypass."],
    ["ko", "subscription-runtime-release-metadata-unavailable", "구독 실행 환경의 릴리스를 확인하지 못했습니다. Linux에서는 downloads.claude.ai에서 Anthropic이 서명한 릴리스 매니페스트를 받아 확인하는데, 이 호스트에 연결할 수 없었습니다. downloads.claude.ai로의 HTTPS 연결(직접 또는 시스템 프록시 경유)을 허용한 뒤 다시 확인하세요. 오프라인으로 확인을 건너뛰는 방법은 없습니다."],
    ["en", "subscription-runtime-native-required", "This subscription needs the provider's native program, not its npm package. For Claude Code, run claude install or use its official installer; for Kimi Code, use its official installer and choose the new file. Then remove the npm copy and check again."],
    ["ko", "subscription-runtime-native-required", "이 구독에는 npm 패키지가 아니라 제공사의 네이티브 프로그램이 필요합니다. Claude Code는 claude install 또는 공식 설치 프로그램으로 설치하고, Kimi Code는 공식 설치 프로그램으로 설치한 뒤 새 파일을 선택하세요. 그다음 npm으로 설치한 복사본을 제거하고 다시 확인하세요."],
    ["ko", "subscription-model-not-supported", "선택한 모델을 사용할 수 없습니다. 설정에서 지원되는 모델을 선택하세요."],
    ["en", "subscription-model-not-supported", "The selected model is unavailable. Choose a supported model in Settings."],
    ["en", "invalid-telemetry-endpoint", "Enter an HTTPS URL on the allowed host list, without embedded credentials or a fragment. Clear the field to disable this destination."],
    ["ko", "invalid-telemetry-endpoint", "허용된 호스트의 HTTPS 주소를 입력하세요. 주소에 계정 정보나 프래그먼트를 포함할 수 없습니다. 비워 두면 이 주소로 전송하지 않습니다."],
    ["en", "invalid-telemetry-level", "Choose Off, Crash, Error or All."],
    ["ko", "invalid-telemetry-level", "끔, 충돌, 오류, 전체 중 하나를 선택하세요."],
    ["en", "input-attestation-refused", "We couldn’t verify your input. Try again in the active window."],
    ["ko", "input-attestation-refused", "입력을 확인할 수 없습니다. 활성 창에서 다시 시도해 주세요."],
    ["ko", "invalid-send-request-id", "잘못된 입력입니다."],
    ["en", "invalid-send-request-id", "Invalid input."],
    ["ko", "sub-agent-runner-unavailable", "지금은 서브에이전트를 사용할 수 없습니다."],
    ["en", "sub-agent-runner-unavailable", "Sub-agents are unavailable right now."],
    ["ko", "sub-agent-transcript-not-found", "서브에이전트 대화 기록을 찾을 수 없습니다."],
    ["en", "sub-agent-transcript-not-found", "The sub-agent transcript could not be found."],
  ] as const)("localizes the %s message for %s", (locale, code, expectedMessage) => {
    const previousLocale = getLocale();
    try {
      setLocale(locale);
      expect(formatIpcError(code, undefined)).toBe(expectedMessage);
      expect(formatIpcError(code, "Backend detail")).toBe(expectedMessage);
    } finally {
      setLocale(previousLocale);
    }
  });

  it.each([
    ["invalid-arguments", "formatIpcError.invalidInput"],
    ["no-alerts-service", "formatIpcError.notificationUnavailable"],
    ["predecessor-not-removable", "alerts.predecessorNotRemovable"],
    ["predecessor-policy-locked", "alerts.predecessorPolicyLocked"],
    ["predecessor-removal-failed", "alerts.predecessorRemovalFailed"],
  ])("localizes the alert IPC error %s", (code, messageKey) => {
    expect(formatIpcError(code, undefined)).toBe(t(messageKey));
    expect(formatIpcError(code, undefined)).not.toContain(code);
  });

  it("localizes an alert kind that disappeared before consent was submitted", () => {
    expect(formatIpcError("kind-not-registered", undefined)).toBe(
      "이 알림 유형은 더 이상 사용할 수 없습니다. 알림 설정을 새로고침해 주세요.",
    );
  });
  it("resolves a known common code from the default map", () => {
    // The map now holds translation keys; formatIpcError resolves them via t().
    expect(formatIpcError("invalid-key", undefined)).toBe(
      "유효하지 않은 키입니다.",
    );
  });

  it("Layer-0 directory denials resolve from the shared table, not a raw code", () => {
    // Use the shared IPC error table across surfaces so workspace denials never leak raw codes.
    for (const code of ["path-not-allowed", "sensitive-path"]) {
      const message = formatIpcError(code, undefined);
      expect(message).not.toContain(code);
      expect(message).toBe(t("chatPreviewRail.fileErrorNotAllowed"));
    }
  });

  it("renders the SAME string the removed local codeMap overrides produced", () => {
    // The workspaces panel and the file preview both mapped these two codes to `chatPreviewRail.fileErrorNotAllowed`. Their
    // local copies are gone; this pins that dropping them changed no rendered string.
    const previousOverride = t("chatPreviewRail.fileErrorNotAllowed");
    expect(formatIpcError("path-not-allowed", undefined)).toBe(previousOverride);
    expect(formatIpcError("sensitive-path", undefined)).toBe(previousOverride);
  });

  it("codeMap overrides win over the common default", () => {
    expect(
      formatIpcError("invalid-key", undefined, {
        codeMap: { "invalid-key": "유효하지 않은 승인 키입니다." },
      }),
    ).toBe("유효하지 않은 승인 키입니다.");
  });

  it("returns backend message verbatim when code is unknown and no fallbackContext", () => {
    expect(formatIpcError("never-seen-code", "백엔드가 보낸 메시지입니다")).toBe(
      "백엔드가 보낸 메시지입니다",
    );
  });

  it("prefixes backend message with fallbackContext when supplied", () => {
    expect(
      formatIpcError("never-seen-code", "디테일", {
        fallbackContext: "리뷰어 오류",
      }),
    ).toBe("리뷰어 오류: 디테일");
  });

  it("uses raw code with fallbackContext when message is empty", () => {
    expect(
      formatIpcError("never-seen-code", undefined, {
        fallbackContext: "리뷰어 오류",
      }),
    ).toBe("리뷰어 오류: never-seen-code");
  });

  it("returns generic Korean fallback when both code and message are absent", () => {
    expect(formatIpcError(undefined, undefined)).toBe("알 수 없는 오류가 발생했습니다.");
  });

  it("recognizes intent-gate code from cross-cutting PR #826", () => {
    expect(formatIpcError("user-keyboard-required", undefined)).toContain(
      "활성 사용자 입력",
    );
  });

  it("maps reviewer-rewire-failed to the Korean rollback message", () => {
    expect(formatIpcError("reviewer-rewire-failed", undefined)).toContain(
      "권한 검토 모델",
    );
  });
});

describe("attachmentRejectionMessage", () => {
  it("names the file and gives main's reason, in English and in Korean", () => {
    const previousLocale = getLocale();
    try {
      setLocale("en");
      expect(attachmentRejectionMessage([{ name: "setup.exe", reason: "denied-extension" }]))
        .toBe("Could not attach \"setup.exe\". This file type is blocked.");
      expect(attachmentRejectionMessage([{ name: "big.png", reason: "image-too-large" }]))
        .toBe("Could not attach \"big.png\". The image is larger than 25 MB.");
      setLocale("ko");
      expect(attachmentRejectionMessage([{ name: "setup.exe", reason: "denied-extension" }]))
        .toBe("\"setup.exe\" 파일을 첨부하지 못했습니다. 차단된 파일 형식입니다.");
      expect(attachmentRejectionMessage([{ name: "notes.txt", reason: "too-many" }]))
        .toBe("\"notes.txt\" 파일을 첨부하지 못했습니다. 메시지 하나에 5개까지만 첨부할 수 있습니다.");
    } finally {
      setLocale(previousLocale);
    }
  });

  it("names the first three files of a larger batch and counts the rest", () => {
    const previousLocale = getLocale();
    try {
      setLocale("en");
      expect(attachmentRejectionMessage([
        { name: "a.exe", reason: "denied-extension" },
        { name: "docs", reason: "not-a-file" },
        { name: ".env", reason: "sensitive-path" },
        { name: "gone.txt", reason: "not-found" },
        { name: "late.txt", reason: "drop-expired" },
      ])).toBe(
        "5 files were not attached. \"a.exe\": This file type is blocked. \"docs\": Folders cannot be attached. "
        + "\".env\": It is in a protected location. And 2 more.",
      );
    } finally {
      setLocale(previousLocale);
    }
  });

  it("strips characters that would hide or reorder a file name", () => {
    const previousLocale = getLocale();
    try {
      setLocale("en");
      expect(attachmentRejectionMessage([{ name: "evil\u202Egnp.exe", reason: "denied-extension" }]))
        .toBe("Could not attach \"evilgnp.exe\". This file type is blocked.");
    } finally {
      setLocale(previousLocale);
    }
  });
});
