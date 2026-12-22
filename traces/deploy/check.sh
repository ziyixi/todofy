#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): an export needs the token.
set -euo pipefail
host=${PUBLIC_HOST:?}

# A host that is still settling after the deploy (no answer or a 5xx) is asked again 15 s later, at most nine
# times; any other answer than the Worker's own 401 fails at once.
waits=0
while :; do
  code=$(curl -sS -o /dev/null --max-time 15 --proto '=https' -X POST -H 'content-type: application/json' \
    --data '{}' -w '%{http_code}' "https://$host/v1/traces") || true
  case "$code" in
    ''|000|5??) ;;
    *) break ;;
  esac
  if [ "$waits" -ge 9 ]; then break; fi
  waits=$((waits + 1))
  echo "Trace store: ${code:-no answer}; asking again in 15 s (wait $waits of 9)."
  sleep 15
done
if [ "$code" != 401 ]; then
  echo "TRACES_INGEST_BOUNDARY_FAILED: ${code:-no answer}" >&2
  exit 1
fi
echo "Trace store: 401 without the token."
