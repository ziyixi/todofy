#!/usr/bin/env bash
# Installs or updates Tasks.app from the newest GitHub Release (the version the update feed names) into
# /Applications, then opens it. After this first install Sparkle keeps it up to date.
#   curl -fsSL https://raw.githubusercontent.com/ziyixi/todofy/main/tasks/mac/scripts/install.sh | bash
set -euo pipefail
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
codesign --verify --deep --strict "$work/Tasks.app"
osascript -e 'tell application id "science.ziyixi.tasks" to quit' >/dev/null 2>&1 || true
rm -rf /Applications/Tasks.app
ditto "$work/Tasks.app" /Applications/Tasks.app
open /Applications/Tasks.app
echo "installed $(defaults read /Applications/Tasks.app/Contents/Info CFBundleShortVersionString)"
