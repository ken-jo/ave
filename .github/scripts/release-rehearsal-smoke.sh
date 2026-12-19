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

if [ "$phase" = prepare ]; then
  mkdir "$layout"
  case "$target" in
    mac)
      dmg="$(single "$assets"/*.dmg)"
      zip="$(single "$assets"/*.zip)"
      mkdir "$layout/dmg" "$layout/zip"
      hdiutil attach -readonly -nobrowse -mountpoint "$layout/dmg" "$dmg"
      trap 'hdiutil detach "$layout/dmg"' EXIT
      ditto "$layout/dmg/Ave.app" "$layout/Ave.app"
      ditto -x -k "$zip" "$layout/zip"
      verify_asar "$layout/Ave.app/Contents/Resources/app.asar"
      verify_asar "$layout/zip/Ave.app/Contents/Resources/app.asar"
      codesign --display --verbose=2 "$layout/Ave.app" || true
      node scripts/verify-macos-package-arch.mjs "$layout/Ave.app"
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
  mac)
    # Permit the harness's local control socket. Leave the DMG bundle intact.
    profile='(version 1) (allow default) (deny network-outbound (remote ip "*:*")) (allow network-outbound (remote ip "localhost:*"))'
    sandbox-exec -p "$profile" "${args[@]}"
    ;;
  linux)
    linux_check node "scripts/$check.mjs" --target linux --release-dir "$layout/deb"
    if [ "$phase" = smoke ]; then
      image="$(single "$assets"/*.AppImage)"
      export APPIMAGE_EXTRACT_AND_RUN=1
      linux_check node scripts/smoke-packaged-app.mjs --target linux \
        --release-dir "$layout/appimage" --appimage "$image"
    fi
    ;;
  win) "${args[@]}" ;;
  *) exit 1 ;;
esac
