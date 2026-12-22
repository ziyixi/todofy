#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the addresses programs call, the only ones no login stands before,
# need a program's key. A well-formed unknown one also reaches the Durable Object, which starts there before any caller.
set -euo pipefail
host=${PUBLIC_HOST:?}
key="pcloud_$(printf '%032d' 0)_$(printf '%043d' 0)"

# A host that is still settling after the deploy (no answer or a 5xx) is asked again 15 s later, at most nine times in
# all; any other answer than the Worker's own 401 fails at once.
waits=0
for path in /directory /openapi/watch.json /call/watch/api/v1/watches /mcp; do
  while :; do
    code=$(curl -sS -o /dev/null --max-time 15 --proto '=https' -H "Authorization: Bearer $key" \
      -w '%{http_code}' "https://$host$path") || true
    case "$code" in
      ''|000|5??) ;;
      *) break ;;
    esac
    if [ "$waits" -ge 9 ]; then break; fi
    waits=$((waits + 1))
    echo "$path: ${code:-no answer}; asking again in 15 s (wait $waits of 9)."
    sleep 15
  done
  if [ "$code" != 401 ]; then
    echo "PROGRAM_BOUNDARY_FAILED: $path answers ${code:-nothing}" >&2
    exit 1
  fi
  echo "$path: 401 for an unknown key."
done
