#!/usr/bin/env bash
# Installs or updates Tasks.app from the newest GitHub Release (the version the update feed names) into
# /Applications, then opens it. After this first install Sparkle keeps it up to date.
#   curl -fsSL https://raw.githubusercontent.com/ziyixi/todofy/main/tasks/mac/scripts/install.sh | bash
# Pass TASKS_MAC_CERT_SHA1=<40-hex> (or --cert-sha1 <40-hex>) to pin the signing leaf certificate SHA-1.
set -euo pipefail
cert_sha1="${TASKS_MAC_CERT_SHA1:-}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --cert-sha1)
      shift
      if [ "$#" -eq 0 ]; then
        echo "--cert-sha1 requires a 40-hex SHA-1 fingerprint" >&2
        exit 2
      fi
      cert_sha1="$1"
      ;;
    *)
      echo "usage: install.sh [--cert-sha1 <40-hex-sha1>]" >&2
      exit 2
      ;;
  esac
  shift
done
if [ -n "$cert_sha1" ] && [[ ! "$cert_sha1" =~ ^[0-9A-Fa-f]{40}$ ]]; then
  echo "invalid TASKS_MAC_CERT_SHA1: expected 40 hex characters" >&2
  exit 2
fi
feed="https://github.com/ziyixi/todofy/releases/download/tasks-mac-appcast/appcast.xml"
url="$(curl -fsSL "$feed" | sed -n 's/.*<enclosure url="\([^"]*\)".*/\1/p' | head -n 1)"
case "$url" in
  https://github.com/ziyixi/todofy/releases/download/tasks-mac-v*/Tasks-*.zip) ;;
  *) echo "no Tasks release in the update feed" >&2; exit 1 ;;
esac
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/Tasks.zip" "$url"
ditto -x -k "$work/Tasks.zip" "$work"
if [ -n "$cert_sha1" ]; then
  codesign --verify --deep --strict -R "=certificate leaf = H\"$cert_sha1\"" "$work/Tasks.app"
else
  codesign --verify --deep --strict "$work/Tasks.app"
fi
osascript -e 'tell application id "science.ziyixi.tasks" to quit' >/dev/null 2>&1 || true
rm -rf /Applications/Tasks.app
ditto "$work/Tasks.app" /Applications/Tasks.app
open /Applications/Tasks.app
echo "installed $(defaults read /Applications/Tasks.app/Contents/Info CFBundleShortVersionString)"
