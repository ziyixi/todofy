#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): only the upload route bypasses Access, and the export routes are off.
# The upload route reaches the Worker without an Access login, through the Bypass application "recall machine routes"
# (docs/design.md section 2.1), and the Worker refuses a request without a token itself: 401 UNAUTHORIZED once the owner
# made the route's token in 设置, 503 NOT_CONFIGURED before, each a google.rpc.Status in JSON. A 302 to the Access login
# page means the Bypass does not cover it. The two export routes are off (EXPORT_ROUTES is not set): the Worker answers
# them 404 NOT_FOUND, or Access answers its login page once the Bypass no longer lists them; either passes, anything else
# fails. Only "no connection" and a 5xx that is not the Worker's own answer are retried (10 x 15 s); nothing is followed,
# and only the path, the status and the reason are printed.
set -euo pipefail
issuer=${ACCESS_ISSUER:?}
host=${PUBLIC_HOST:?}
body="$RUNNER_TEMP/recall-probe-body"
# shellcheck source=tools/deploy-probes/lookup.sh
source "$(dirname "$0")/../../tools/deploy-probes/lookup.sh"
for check in 'POST /api/machine/v1/batches' 'GET /api/machine/v1/changes' \
  'GET /api/machine/v1/blobs/2026/10/00000000-0000-4000-8000-000000000000.txt.gz'; do
  read -r method path <<<"$check"
  for attempt in $(seq 1 10); do
    rm -f "$body"
    ask -o "$body" -X "$method" -w '%{http_code}|%{content_type}|%{redirect_url}' "https://$host$path"
    IFS='|' read -r code media location <<<"$answer"
    media=${media%%;*}
    reason=$(grep -oE '"reason": ?"(UNAUTHORIZED|NOT_CONFIGURED|NOT_FOUND)"' "$body" 2>/dev/null | grep -oE '[A-Z_]+' || true)
    if [ "$path" != /api/machine/v1/batches ]; then
      if [ "$code" = 302 ] && [[ "$location" == "$issuer/cdn-cgi/access/login/"* ]]; then
        echo "$method $path: behind the Access login (the export routes are off)."
        continue 2
      fi
      if [ "$code" = 404 ] && [ "$reason" = NOT_FOUND ] && [ "$media" = application/json ]; then
        echo "$method $path: 404 NOT_FOUND from the Worker: the export routes are off (attempt $attempt)."
        continue 2
      fi
    else
      if [ "$code" = 302 ] && [[ "$location" == "$issuer/cdn-cgi/access/login/"* ]]; then
        echo "$method $path: Access answered instead of the Worker: the Bypass does not cover this route." >&2
        exit 1
      fi
      if { [ "$code" = 401 ] && [ "$reason" = UNAUTHORIZED ]; } || { [ "$code" = 503 ] && [ "$reason" = NOT_CONFIGURED ]; }; then
        if [ "$media" = application/json ]; then
          echo "$method $path: $code $reason from the Worker without an Access login (attempt $attempt)."
          continue 2
        fi
      fi
    fi
    case "$code" in
      ''|000|5??)
        sleep 15
        continue
        ;;
    esac
    echo "$method $path was answered with $code ${media:-(no media type)}, not what that route answers." >&2
    exit 1
  done
  echo "$method $path never reached the Worker (last status ${code:-none})." >&2
  exit 1
done
rm -f "$body"
