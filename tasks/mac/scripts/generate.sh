#!/usr/bin/env bash
# Generates the Mac app's API types (proto/tools/gen_swift.py over tasks.ui.v1 and todofy.mail.v1) and design tokens (gen_tokens.py over
# packages/ui-tokens and the web's styles.css) into Sources/TasksKit/Generated. Neither is committed (root AGENTS).
# buf is the repository's pinned version (pnpm-workspace.yaml catalog); it is fetched once into the user cache.
set -euo pipefail
mac="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="$(cd "$mac/../.." && pwd)"
out="$mac/Sources/TasksKit/Generated"
version="$(sed -n 's/^  "@bufbuild\/buf": "\(.*\)"$/\1/p' "$repo/pnpm-workspace.yaml")"
[ -n "$version" ] || { echo "no @bufbuild/buf version in pnpm-workspace.yaml" >&2; exit 1; }

buf="${BUF:-}"
if [ -z "$buf" ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64 ;;
    Darwin-x86_64) platform=darwin-x64 ;;
    Linux-x86_64) platform=linux-x64 ;;
    Linux-aarch64) platform=linux-aarch64 ;;
    *) echo "unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
  esac
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/tasks-mac/buf-$version-$platform"
  if [ ! -x "$cache/package/bin/buf" ]; then
    mkdir -p "$cache"
    (cd "$cache" && npm pack --silent "@bufbuild/buf-$platform@$version" >/dev/null && tar -xzf ./*.tgz && rm -f ./*.tgz)
  fi
  buf="$cache/package/bin/buf"
fi

mkdir -p "$out"
# Tasks' own API, and Todofy's mail API that the Tasks Worker serves on the same origin (the web's mail-api.ts).
(cd "$repo/proto" && "$buf" build --path tasks/ui/v1 -o '-#format=json') |
  python3 "$repo/proto/tools/gen_swift.py" --package tasks.ui.v1 --namespace TasksApi "$out/TasksApi.swift"
(cd "$repo/proto" && "$buf" build --path todofy/mail/v1 -o '-#format=json') |
  python3 "$repo/proto/tools/gen_swift.py" --package todofy.mail.v1 --namespace MailApi "$out/MailApi.swift"
python3 "$mac/scripts/gen_tokens.py" "$repo/packages/ui-tokens/src/tokens.css" "$repo/tasks/web/src/styles.css" \
  "$repo/tasks/shared/colors.ts" "$out/Tokens.swift"
echo "generated $out"
