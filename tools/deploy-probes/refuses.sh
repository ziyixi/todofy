#!/usr/bin/env bash
# Verify that the paths no login stands before refuse a caller themselves: each answers 401. Never follow or print a body.
# Usage: refuses.sh [--key <token>] [--json] <method> <path>...
#   --key   send this well-formed but unknown bearer token   --json  the 401 must be JSON, without a redirect
# A host still settling after the deploy (no answer or a 5xx) is asked again 15 s later, at most nine times over all the
# paths; any other answer fails at once.
set -euo pipefail
host=${PUBLIC_HOST:?public host required}
# shellcheck source=tools/deploy-probes/lookup.sh
source "$(dirname "$0")/lookup.sh"
key=
json=
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --key) key=${2:?token required}; shift 2 ;;
    --json) json=1; shift ;;
    *) echo "Unknown option $1" >&2; exit 2 ;;
  esac
done
request=(-o /dev/null -X "${1:?method required}")
shift
test $# -gt 0
if [ -n "$key" ]; then request+=(-H "Authorization: Bearer $key"); fi

waits=0
for path in "$@"; do
  while :; do
    ask "${request[@]}" -w '%{http_code}|%{content_type}|%{redirect_url}' "https://$host$path"
    IFS='|' read -r code media location <<<"$answer"
    case "$code" in
      ''|000|5??) ;;
      *) break ;;
    esac
    if [ "$waits" -ge 9 ]; then
      echo "$path: still ${code:-no answer} after 9 waits." >&2
      exit 1
    fi
    waits=$((waits + 1))
    echo "$path: ${code:-no answer}; asking again in 15 s (wait $waits of 9)."
    sleep 15
  done
  media=${media%%;*}
  if [ "$code" != 401 ] || { [ -n "$json" ] && { [ "$media" != application/json ] || [ -n "$location" ]; }; }; then
    echo "$path was answered with $code ${media:-(no media type)}, not with the app's own 401." >&2
    exit 1
  fi
  echo "$path: 401 without a valid key."
done
