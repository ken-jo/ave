#!/usr/bin/env bash
set -euo pipefail

phase="${1:?missing phase}"
target="${2:?missing platform}"
unset GH_TOKEN GITHUB_TOKEN GITHUB_RUNTIME_TOKEN ACTIONS_RUNTIME_TOKEN ACTIONS_ID_TOKEN_REQUEST_TOKEN
test "$GITHUB_ACTIONS" = true && test "$RUNNER_ENVIRONMENT" = github-hosted
smoke=.github/scripts/release-rehearsal-smoke.sh

case "$phase/$target" in
  prepare/linux)
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends --no-upgrade \
      xvfb dbus dbus-x11 gnome-keyring rpm rpm2cpio cpio libnss3-tools
    bash "$smoke" prepare linux
    deb=(rehearsal-assets/files/*.deb)
    test "${#deb[@]}" -eq 1 && test -f "${deb[0]}"
    sudo apt-get install -y --no-install-recommends "$PWD/${deb[0]}"
    package="$(dpkg-deb -f "${deb[0]}" Package)"
    test "$(dpkg-query -W -f='${Status} ${Version} ${Architecture}' "$package")" = "install ok installed $PUBLISHED_VERSION amd64"
    installed_asar="$(dpkg-query -L "$package" | awk '/^\/opt\/[^/]+\/resources\/app\.asar$/')"
    test -f "$installed_asar"
    bash "$smoke" use-installed-linux "$installed_asar"
    ;;
  prepare/*|smoke/*)
    bash "$smoke" "$phase" "$target"
    ;;
  prior/linux)
    dbus-run-session -- bash -euo pipefail -c '
      eval "$(printf %s "" | gnome-keyring-daemon --unlock --components=secrets)"
      exec xvfb-run -a node scripts/published-release-updater.mjs linux
    '
    ;;
  prior/mac|prior/win)
    node scripts/published-release-updater.mjs "$target"
    ;;
  *) exit 1 ;;
esac
