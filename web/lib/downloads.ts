import type { Locale } from "./i18n";

type OS = "mac" | "windows" | "linux";

export interface DownloadStep {
  label: string;
  command?: string;
}

export interface DownloadTarget {
  os: OS;
  osLabel: string;
  title: string;
  format: string;
  href: string;
  setupNote: string;
  steps: DownloadStep[];
  extraNote?: string;
}

/**
 * Download buttons link straight to the installer on the R2 release channel.
 *
 * Installers are published under their version,
 * which a static site cannot name ahead of time. The release workflow therefore
 * also writes a stable alias per installer under `latest/`
 * (`scripts/lib/release-channel.mjs`): a copy of the newest versioned file
 * that is always revalidated and downloads under its versioned file name.
 */

/**
 * The release channel's public host. It must equal the origin of
 * `package.json` `build.publish[0].url`, the feed installed apps update from;
 * `test/scripts/release-channel.test.ts` fails when they disagree.
 */
const RELEASE_CHANNEL_ORIGIN = "https://downloads.agent-connector.ai";

/** When downloads are unavailable, show the changelog link and keep setup steps visible. */
export const RELEASE_PUBLISHED = true;

/** The stable `latest/` alias for one installer. */
const latest = (file: string) => `${RELEASE_CHANNEL_ORIGIN}/latest/${file}`;

/** Per-OS download targets. `command`, `os`, `osLabel`, `title`, `format`, and
 *  `href` are locale-neutral; only the human-readable notes and step labels vary. */
export function getDownloads(locale: Locale): DownloadTarget[] {
  const en = locale === "en";
  return [
    {
      os: "mac",
      osLabel: "macOS",
      title: en ? "macOS 15 or later" : "macOS 15 이상",
      format: "DMG, Apple Silicon",
      href: latest("mac-arm64.dmg"),
      setupNote: en
        ? "This build is unsigned. Open the DMG, drag Ave into Applications, then run these commands in Terminal."
        : "서명되지 않은 빌드입니다. DMG를 열어 Ave를 응용 프로그램 폴더로 옮긴 뒤 터미널에서 아래 명령을 실행하세요.",
      steps: [
        {
          label: en ? "Clear the quarantine flag" : "격리 표시 지우기",
          command: 'sudo xattr -dr com.apple.quarantine "/Applications/Ave.app"',
        },
        {
          label: en ? "Open Ave" : "Ave 열기",
          command: 'open "/Applications/Ave.app"',
        },
      ],
      extraNote: en
        ? "For a manual update, open the new DMG, replace Ave in Applications and follow the first-launch steps again."
        : "수동으로 업데이트하려면 새 DMG를 열고 응용 프로그램 폴더의 Ave를 교체한 뒤 첫 실행 단계를 다시 진행하세요.",
    },
    {
      os: "windows",
      extraNote: en
        ? "The installer creates no sandbox account. If you use shell isolation, check MXC readiness in Settings → Permissions after launch."
        : "설치 프로그램은 샌드박스 계정을 만들지 않습니다. 셸 격리를 사용한다면 실행 후 설정 → 권한에서 MXC 준비 상태를 확인하세요.",
      osLabel: "Windows",
      title: en ? "Windows 10 or later" : "Windows 10 이상",
      format: "Installer, x64",
      href: latest("windows-x64-setup.exe"),
      setupNote: en
        ? "Windows may show a SmartScreen warning for the unsigned installer."
        : "서명되지 않은 설치 파일을 열면 Windows에 SmartScreen 경고가 표시될 수 있습니다.",
      steps: [
        { label: en ? "Run the installer you downloaded." : "내려받은 설치 파일을 실행합니다." },
        {
          label: en
            ? "When “Windows protected your PC” appears, choose More info."
            : "“Windows의 PC 보호” 창이 뜨면 추가 정보를 누릅니다.",
        },
        { label: en ? "If Run anyway is available, choose it." : "실행 버튼이 표시되면 누릅니다." },
      ],
    },
    {
      os: "linux",
      osLabel: "Linux",
      title: "AppImage",
      format: "x86_64",
      href: latest("linux-x86_64.AppImage"),
      setupNote: en
        ? "The AppImage needs no installation. Make it executable and run it."
        : "AppImage는 설치가 필요 없습니다. 실행 권한을 주고 바로 실행하세요.",
      steps: [
        { label: en ? "Make it executable" : "실행 권한 주기", command: "chmod +x Ave-*-linux-x86_64.AppImage" },
        { label: en ? "Run it" : "실행", command: "./Ave-*-linux-x86_64.AppImage" },
        {
          label: en ? "If the AppImage reports missing FUSE 2 or libfuse.so.2, use the command below on Debian or Ubuntu before 24.04." : "AppImage에 FUSE 2 또는 libfuse.so.2가 없다고 표시되면 Debian이나 Ubuntu 24.04 미만에서 아래 명령을 실행하세요.",
          command: "sudo apt install libfuse2",
        },
      ],
      extraNote: en
        ? "For the same diagnostic, use sudo apt install libfuse2t64 on Ubuntu 24.04 and later, or sudo dnf install fuse fuse-libs on Fedora."
        : "같은 오류가 발생하면 Ubuntu 24.04 이상에서는 sudo apt install libfuse2t64, Fedora에서는 sudo dnf install fuse fuse-libs를 실행하세요.",
    },
  ];
}
