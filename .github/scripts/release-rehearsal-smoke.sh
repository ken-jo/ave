#!/usr/bin/env bash
set -euo pipefail

phase="${1:?missing phase}"
target="${2:?missing target}"
unset GH_TOKEN GITHUB_TOKEN GITHUB_RUNTIME_TOKEN
export AVE_RELEASE_REHEARSAL=1 AVE_TELEMETRY=off AVE_MARKETPLACE_UPDATE_CHECK=false
assets="$PWD/rehearsal-assets/files"
layout="$PWD/rehearsal-layout"

single() {
  test "$#" -eq 1 && test -e "$1" || {
    echo "Expected exactly one payload, got: $*" >&2
    return 1
  }
  printf '%s\n' "$1"
}

verify_asar() {
  node --input-type=module -e '
    import { verifyRehearsalAppVersion } from "./scripts/lib/release-rehearsal-smoke.mjs";
    await verifyRehearsalAppVersion(...process.argv.slice(1));
  ' "$1" "$(node -p 'require("./package.json").version')"
}

linux_check() {
  # A fresh network namespace has only loopback, which the escape harness uses.
  local user home result
  user="$(id -un)"
  home="$(mktemp -d)"
  result=0
  sudo unshare --net bash -euo pipefail -c '
    ip link set lo up
    if [ -n "$4" ]; then export APPIMAGE_EXTRACT_AND_RUN="$4"; fi
    exec runuser --preserve-environment -u "$1" -- /usr/bin/env "PATH=$2" \
      "HOME=$3" "USER=$1" "LOGNAME=$1" \
      AVE_RELEASE_REHEARSAL=1 AVE_TELEMETRY=off AVE_MARKETPLACE_UPDATE_CHECK=false \
      "${@:5}"
  ' bash "$user" "$PATH" "$home" "${APPIMAGE_EXTRACT_AND_RUN:-}" dbus-run-session -- bash -euo pipefail -c '
    eval "$(printf %s "$1" | gnome-keyring-daemon --unlock --components=secrets)"
    exec xvfb-run -a "$@"
  ' bash "$@" || result=$?
  rm -rf "$home"
  return "$result"
}

mac_check() (
  test "${RUNNER_ENVIRONMENT:-}" = github-hosted
  local anchor="com.apple/ave-rehearsal-$$" token="" enabled
  cleanup() {
    local result=$?
    sudo /sbin/pfctl -a "$anchor" -F rules || result=1
    if [ -n "$token" ]; then sudo /sbin/pfctl -X "$token" || result=1; fi
    exit "$result"
  }
  # Keep Chromium free to install its own sandbox. Block new non-loopback
  # outbound traffic on the disposable runner during the launch checks.
  sudo /sbin/pfctl -s rules | grep -E '^anchor "com\.apple/\*"([[:space:]]|$)' >/dev/null
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  sudo /sbin/pfctl -a "$anchor" -f - <<'RULES'
block return out quick inet from any to ! 127.0.0.1
block return out quick inet6 from any to ! ::1
RULES
  if ! enabled="$(sudo /sbin/pfctl -E 2>&1)"; then
    printf '%s\n' "$enabled" >&2
    return 1
  fi
  token="$(printf '%s\n' "$enabled" | sed -nE 's/^Token[[:space:]]*:[[:space:]]*([0-9]+)$/\1/p')"
  test -n "$token"
  "$@"
)

if [ "$phase" = prepare ]; then
  mkdir "$layout"
  case "$target" in
    mac)
      test "$INSTALLER_ARCH" = arm64
      mac_app="$layout/mac-$INSTALLER_ARCH/Ave.app"
      dmg="$(single "$assets"/*.dmg)"
      zip="$(single "$assets"/*.zip)"
      mkdir "$layout/dmg" "$layout/zip" "$(dirname "$mac_app")"
      hdiutil attach -readonly -nobrowse -mountpoint "$layout/dmg" "$dmg"
      trap 'hdiutil detach "$layout/dmg"' EXIT
      ditto "$layout/dmg/Ave.app" "$mac_app"
      ditto -x -k "$zip" "$layout/zip"
      verify_asar "$mac_app/Contents/Resources/app.asar"
      verify_asar "$layout/zip/Ave.app/Contents/Resources/app.asar"
      codesign --display --verbose=2 "$mac_app" || true
      node scripts/verify-macos-package-arch.mjs "$mac_app"
      # Keep the DMG bundle as the sole launch candidate.
      rm -rf "$layout/zip"
      ;;
    linux)
      test "$(uname -m)" = x86_64
      deb="$(single "$assets"/*.deb)"
      rpm="$(single "$assets"/*.rpm)"
      image="$(single "$assets"/*.AppImage)"
      version="$(node -p 'require("./package.json").version')"
      test "$(dpkg-deb -f "$deb" Version)" = "$version"
      test "$(rpm -qp --qf '%{VERSION}' "$rpm")" = "$version"
      dpkg-deb -x "$deb" "$layout/deb"
      # Extract only the archive needed for the RPM version check.
      mkdir "$layout/rpm"
      rpm2cpio "$rpm" | (cd "$layout/rpm" && cpio --extract --make-directories --quiet '*/resources/app.asar')
      rpm_asar="$(find "$layout/rpm" -type f -name app.asar)"
      test -f "$rpm_asar"
      verify_asar "$rpm_asar"
      payload="$(single "$layout/deb/opt/"*)"
      mv "$payload" "$layout/deb/linux-unpacked"
      verify_asar "$layout/deb/linux-unpacked/resources/app.asar"
      chmod +x "$image"
      mkdir "$layout/appimage"
      (cd "$layout/appimage" && linux_check "$image" --appimage-extract)
      mv "$layout/appimage/squashfs-root" "$layout/appimage/linux-unpacked"
      verify_asar "$layout/appimage/linux-unpacked/resources/app.asar"
      ;;
    win)
      zip="$(single "$assets"/*.zip)"
      mkdir "$layout/win-unpacked"
      "$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" -xf "$zip" -C "$layout/win-unpacked"
      verify_asar "$layout/win-unpacked/resources/app.asar"
      ;;
    *) exit 1 ;;
  esac
  exit
fi

case "$phase" in
  smoke) check=smoke-packaged-app ;;
  escape) check=packaged-escape-gate ;;
  *) exit 1 ;;
esac

args=(node "scripts/$check.mjs" --target "$target" --release-dir "$layout")
case "$target" in
  mac) mac_check "${args[@]}" ;;
  linux)
    linux_check node "scripts/$check.mjs" --target linux --release-dir "$layout/deb"
    if [ "$phase" = smoke ]; then
      image="$(single "$assets"/*.AppImage)"
      export APPIMAGE_EXTRACT_AND_RUN=1
      linux_check node scripts/smoke-packaged-app.mjs --target linux \
        --release-dir "$layout/appimage" --appimage "$image"
    fi
    ;;
  win)
    if [ "$phase" = smoke ]; then
      args+=(--windows-helper-receipt "$PWD/rehearsal-helper-receipt/ave-path-kind.exe.build.json")
    fi
    "${args[@]}"
    ;;
  *) exit 1 ;;
esac
