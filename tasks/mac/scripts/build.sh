#!/usr/bin/env bash
# Builds Tasks.app (Release, unsigned) into tasks/mac/build/Tasks.app: generated sources, then the Xcode project from
# project.yml (XcodeGen, pinned below and fetched once), then xcodebuild. `--test` also runs the unit tests.
# Build number: the commit count of HEAD (Sparkle compares it); version: VERSION's major.minor and that count.
set -euo pipefail
mac="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(cd "$mac/../.." && pwd)"
xcodegen_version=2.49.1
test=false
[ "${1:-}" = "--test" ] && test=true

"$mac/scripts/generate.sh"

xcodegen="${XCODEGEN:-}"
if [ -z "$xcodegen" ]; then
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/tasks-mac/xcodegen-$xcodegen_version"
  if [ ! -x "$cache/xcodegen/bin/xcodegen" ]; then
    mkdir -p "$cache"
    curl -fsSL -o "$cache/xcodegen.zip" \
      "https://github.com/yonaskolb/XcodeGen/releases/download/$xcodegen_version/xcodegen.zip"
    (cd "$cache" && unzip -q -o xcodegen.zip && rm xcodegen.zip)
  fi
  xcodegen="$cache/xcodegen/bin/xcodegen"
fi
(cd "$mac" && "$xcodegen" generate --quiet)

build_number="$(git -C "$repo" rev-list --count HEAD 2>/dev/null || echo 1)"
version="$(tr -d '[:space:]' <"$mac/VERSION").$build_number"
commit="$(git -C "$repo" rev-parse HEAD 2>/dev/null || echo unknown)"
# Sparkle's EdDSA public key; without it the app builds with updates off (Updater only starts with a key).
public_key=""
[ -f "$mac/Config/sparkle-public-key" ] && public_key="$(tr -d '[:space:]' <"$mac/Config/sparkle-public-key")"
settings=(
  "MARKETING_VERSION=$version"
  "CURRENT_PROJECT_VERSION=$build_number"
  "TASKS_SOURCE_COMMIT=$commit"
  "SPARKLE_PUBLIC_KEY=$public_key"
)
derived="$mac/build/derived"
log="$mac/build/xcodebuild.log"
mkdir -p "$mac/build"
# The full log stays in build/xcodebuild.log; a failure prints its errors.
xcode() {
  if ! xcodebuild -project "$mac/Tasks.xcodeproj" -scheme Tasks -derivedDataPath "$derived" "${settings[@]}" "$@" \
    >"$log" 2>&1; then
    grep -E "error:|Failing tests:|failed \(" "$log" | sort -u | head -n 80 || true
    tail -n 15 "$log"
    exit 1
  fi
}
if $test; then
  xcode -configuration Debug -destination 'platform=macOS' test
  grep -E "Executed [0-9]+ test" "$log" | tail -n 1
  (cd "$repo/proto/swift" && swift test 2>&1 | tail -n 5)
fi
xcode -configuration Release -destination 'generic/platform=macOS' build
rm -rf "$mac/build/Tasks.app"
cp -R "$derived/Build/Products/Release/Tasks.app" "$mac/build/Tasks.app"
printf "%s %s\n" "$version" "$build_number" >"$mac/build/version"
echo "built $mac/build/Tasks.app ($version, build $build_number)"
