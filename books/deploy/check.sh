#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the converter's door, the one path no login stands before, needs
# its token.
set -euo pipefail
host=${PUBLIC_HOST:?}

# A host that is still settling after the deploy (no answer or a 5xx) is asked again 15 s later, at most nine
# times; any other answer than the Worker's own 401 fails at once.
waits=0
while :; do
  code=$(curl -sS -o /dev/null --max-time 15 --proto '=https' -X POST -H 'content-type: application/json' \
    --data '{}' -w '%{http_code}' "https://$host/api/convert/v1/books:claim") || true
  case "$code" in
    ''|000|5??) ;;
    *) break ;;
  esac
  if [ "$waits" -ge 9 ]; then break; fi
  waits=$((waits + 1))
  echo "Converter's door: ${code:-no answer}; asking again in 15 s (wait $waits of 9)."
  sleep 15
done
if [ "$code" != 401 ]; then
  echo "BOOKS_CONVERT_BOUNDARY_FAILED: ${code:-no answer}" >&2
  exit 1
fi
echo "Converter's door: 401 without the token."
