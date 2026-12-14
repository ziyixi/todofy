#!/usr/bin/env bash
# Installs or updates Tasks.app from the newest GitHub Release (the version the update feed names) into
# /Applications, then opens it. It waits for the running app (and any Sparkle install it started) to exit, checks the
# copied version and tries again if something else replaced it. After this first install Sparkle keeps it up to date.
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
version="${url##*/Tasks-}"
version="${version%.zip}"
app=/Applications/Tasks.app
binary="$app/Contents/MacOS/Tasks"
# Sparkle's downloads and its installer for this app; an update it staged earlier installs when the app quits.
sparkle="$HOME/Library/Caches/science.ziyixi.tasks/org.sparkle-project.Sparkle"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/Tasks.zip" "$url"
ditto -x -k "$work/Tasks.zip" "$work"
if [ -n "$cert_sha1" ]; then
  codesign --verify --deep --strict -R "=certificate leaf = H\"$cert_sha1\"" "$work/Tasks.app"
else
  codesign --verify --deep --strict "$work/Tasks.app"
fi

# Waits up to $2 seconds for no process to match the pattern $1.
gone() {
  local waited=0
  while pgrep -f "$1" >/dev/null 2>&1; do
    [ "$waited" -ge "$2" ] && return 1
    sleep 1
    waited=$((waited + 1))
  done
}

# Waits up to 15 seconds for the app to be running.
started() {
  local waited=0
  until pgrep -f "$binary" >/dev/null 2>&1; do
    [ "$waited" -ge 15 ] && return 1
    sleep 1
    waited=$((waited + 1))
  done
}

installed() {
  /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$app/Contents/Info.plist" 2>/dev/null || true
}

# Quits the app and waits until it and any Sparkle installer it started have exited, so nothing replaces the copy
# below; then drops what Sparkle staged, which would otherwise install an older update over it at the next quit.
stop() {
  osascript -e 'tell application id "science.ziyixi.tasks" to quit' >/dev/null 2>&1 || true
  if ! gone "$binary" 20; then
    pkill -TERM -f "$binary" || true
    gone "$binary" 10 || { echo "Tasks did not quit" >&2; return 1; }
  fi
  if ! gone "$sparkle" 60 || ! gone "$app/Contents/Frameworks/Sparkle.framework" 60; then
    echo "Sparkle's installer is still running" >&2
    return 1
  fi
  rm -rf "$sparkle/PersistentDownloads" "$sparkle/Installation"
}

for attempt in 1 2 3; do
  stop || { sleep 5; continue; }
  rm -rf "$app"
  ditto "$work/Tasks.app" "$app"
  [ "$(installed)" = "$version" ] && break
  echo "attempt $attempt left $(installed) instead of $version; trying again" >&2
  sleep 5
done
if [ "$(installed)" != "$version" ]; then
  echo "could not install Tasks $version (found $(installed))" >&2
  exit 1
fi
for attempt in 1 2 3; do
  open "$app" && started && break
  echo "Tasks did not start (attempt $attempt); trying again" >&2
  sleep 3
done
started || { echo "Tasks $version is installed but did not start" >&2; exit 1; }
echo "installed $version"
