#!/usr/bin/env bash
# Packs a signed Tasks.app for a GitHub Release: Tasks-<version>.zip and appcast.xml (Sparkle's feed, one item) in OUT.
# The update is signed with Sparkle's EdDSA key from the file TASKS_MAC_SPARKLE_KEY_FILE; Sparkle's tools are fetched
# once (pinned version and checksum). Usage: package.sh APP OUT VERSION BUILD_NUMBER DOWNLOAD_URL
set -euo pipefail
app="$1"
out="$2"
version="$3"
build_number="$4"
url="$5"
sparkle_version=2.10.1
sparkle_sha256=1a856d2a9edb8e628de88121d7be04cf0e2167f8641650b78fca00b14244cf27
tools="${XDG_CACHE_HOME:-$HOME/.cache}/tasks-mac/sparkle-$sparkle_version"
if [ ! -x "$tools/bin/sign_update" ]; then
  mkdir -p "$tools"
  curl -fsSL -o "$tools/sparkle.tar.xz" \
    "https://github.com/sparkle-project/Sparkle/releases/download/$sparkle_version/Sparkle-$sparkle_version.tar.xz"
  echo "$sparkle_sha256  $tools/sparkle.tar.xz" | shasum -a 256 -c - >/dev/null
  tar -xf "$tools/sparkle.tar.xz" -C "$tools"
  rm "$tools/sparkle.tar.xz"
fi

mkdir -p "$out"
zip="$out/Tasks-$version.zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
# sign_update prints the item's attributes: sparkle:edSignature="…" length="…"
attributes="$("$tools/bin/sign_update" --ed-key-file "$TASKS_MAC_SPARKLE_KEY_FILE" "$zip")"
case "$attributes" in
  *'sparkle:edSignature="'*'length="'*) ;;
  *) echo "sign_update gave no signature" >&2; exit 1 ;;
esac
published="$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')"
cat >"$out/appcast.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Tasks for Mac</title>
    <item>
      <title>$version</title>
      <pubDate>$published</pubDate>
      <sparkle:version>$build_number</sparkle:version>
      <sparkle:shortVersionString>$version</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
      <enclosure url="$url" $attributes type="application/octet-stream"/>
    </item>
  </channel>
</rss>
XML
echo "packed $zip"
