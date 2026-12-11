#!/usr/bin/env bash
# Signs a built Tasks.app inside out: Sparkle's helpers, the frameworks, the widget with its sandbox entitlements, then
# the app. TASKS_MAC_SIGN_IDENTITY names the keychain identity (the release's self-signed certificate, whose stable
# designated requirement keeps Keychain access and Sparkle updates working across versions); without it the app is
# signed ad hoc, which suits a local or branch build.
set -euo pipefail
mac="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
app="${1:-$mac/build/Tasks.app}"
identity="${TASKS_MAC_SIGN_IDENTITY:--}"
sign() { codesign --force --timestamp=none --sign "$identity" "$@"; }

sparkle="$app/Contents/Frameworks/Sparkle.framework"
if [ -d "$sparkle" ]; then
  for xpc in "$sparkle"/Versions/B/XPCServices/*.xpc; do
    [ -e "$xpc" ] && sign --preserve-metadata=entitlements "$xpc"
  done
  [ -e "$sparkle/Versions/B/Autoupdate" ] && sign "$sparkle/Versions/B/Autoupdate"
  [ -e "$sparkle/Versions/B/Updater.app" ] && sign "$sparkle/Versions/B/Updater.app"
  sign "$sparkle"
fi
for framework in "$app"/Contents/Frameworks/*.framework; do
  [ "$framework" = "$sparkle" ] || sign "$framework"
done
sign --entitlements "$mac/Config/Widget.entitlements" "$app/Contents/PlugIns/TasksWidget.appex"
sign --entitlements "$mac/Config/App.entitlements" "$app"
codesign --verify --deep --strict "$app"
codesign --display --requirements - "$app" 2>/dev/null | sed -n 's/^designated => /designated requirement: /p'
