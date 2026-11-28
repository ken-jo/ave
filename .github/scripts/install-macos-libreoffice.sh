#!/usr/bin/env bash

readonly LIBREOFFICE_VERSION=26.8.3
readonly LIBREOFFICE_URL="https://downloadarchive.documentfoundation.org/libreoffice/old/${LIBREOFFICE_VERSION}.1/mac/aarch64/LibreOffice_${LIBREOFFICE_VERSION}.1_MacOS_aarch64.dmg"
readonly LIBREOFFICE_SHA256=de943203795e5057785f65515063e2db5eb60b0bb6d8e2534fec59e5cc5fb988
readonly DOWNLOAD_ATTEMPTS=5

download_verified_dmg() {
  local dmg=$1 attempt effective_url mirror digest

  # Each request starts at the redirector so it can select a mirror again.
  for ((attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++)); do
    digest=unavailable
    if effective_url=$(curl -q --fail --silent --show-error --location \
      --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 300 \
      --write-out '%{url_effective}' --output "$dmg" "$LIBREOFFICE_URL"); then
      digest=$(shasum -a 256 "$dmg")
      digest=${digest%% *}
    fi
    mirror=${effective_url#https://}
    mirror=${mirror%%/*}
    printf 'Attempt %s/%s from %s: SHA-256 %s\n' \
      "$attempt" "$DOWNLOAD_ATTEMPTS" "${mirror:-unknown mirror}" "$digest"
    if [[ $digest == "$LIBREOFFICE_SHA256" ]]; then
      return 0
    fi
    rm -f "$dmg"
  done

  printf 'No mirror supplied the expected SHA-256 %s after %s attempts\n' \
    "$LIBREOFFICE_SHA256" "$DOWNLOAD_ATTEMPTS" >&2
  return 1
}

install_libreoffice() (
  set -euo pipefail
  work_dir=$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is not set}/libreoffice.XXXXXX")
  dmg="$work_dir/download.dmg"
  mount_point="$work_dir/mount"
  app=/Applications/LibreOffice.app
  trap 'rm -rf "$work_dir"' EXIT

  if [[ -e $app || -L $app ]]; then
    printf 'Expected a clean install destination: %s\n' "$app" >&2
    return 1
  fi

  download_verified_dmg "$dmg"
  mkdir "$mount_point"
  hdiutil attach "$dmg" -readonly -nobrowse -mountpoint "$mount_point"
  trap 'hdiutil detach "$mount_point" && rm -rf "$work_dir"' EXIT
  ditto "$mount_point/LibreOffice.app" "$app"
  hdiutil detach "$mount_point"
  trap 'rm -rf "$work_dir"' EXIT

  installed_version=$("$app/Contents/MacOS/soffice" --version)
  printf '%s\n' "$installed_version"
  case "$installed_version" in
    "LibreOffice $LIBREOFFICE_VERSION."* | "LibreOffice $LIBREOFFICE_VERSION "* | "LibreOffice $LIBREOFFICE_VERSION") ;;
    *)
      printf 'Expected LibreOffice version %s\n' "$LIBREOFFICE_VERSION" >&2
      return 1
      ;;
  esac
)

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  install_libreoffice
fi
