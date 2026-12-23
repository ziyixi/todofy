#!/usr/bin/env bash
# Verify Access's login redirect; never follow it or print the response/location.
set -euo pipefail
issuer=${ACCESS_ISSUER:?Access issuer required}
host=${PUBLIC_HOST:?public host required}
test $# -gt 0
# The runner's own resolver first. On an app's first release it may be asked before the name exists and then answers
# "no such name" for minutes, so each failed lookup (curl's exit 6) goes on to the next one, asked later.
resolvers=('' https://cloudflare-dns.com/dns-query https://dns.google/dns-query)
resolver=0
for path in "$@"; do
  [[ "$path" == /* && "$path" != //* && "$path" != *$'\n'* ]]
  for attempt in $(seq 1 10); do
    status=0
    options=(-sS -o /dev/null --max-time 15 --proto '=https')
    if [ -n "${resolvers[resolver]}" ]; then options+=(--doh-url "${resolvers[resolver]}"); fi
    answer=$(curl "${options[@]}" -w '%{http_code} %{redirect_url}' "https://$host$path" 2>/dev/null) || status=$?
    code=${answer%% *}
    location=${answer#* }
    # curl gave up before the answer was complete, for example when a 302's headers arrived but its body stalled
    # until --max-time: curl then reports the 302 with an empty location. Ask again, as for a lost connection.
    if [ "$status" -ne 0 ]; then code=000; fi
    if [ "$status" -eq 6 ]; then resolver=$(((resolver + 1) % ${#resolvers[@]})); fi
    case "$code" in
      302)
        login="$issuer/cdn-cgi/access/login/$host"
        case "$location" in
          "$login"|"$login?"*|"$login/"*)
            echo "Access answered $path with 302 to its login page for this host (attempt $attempt)."
            continue 2
            ;;
        esac
        echo "$path: 302 to somewhere other than the Access login page for this host." >&2
        exit 1
        ;;
      ''|000|5??) sleep 15 ;;
      *)
        echo "$path was answered with $code without Access." >&2
        exit 1
        ;;
    esac
  done
  echo "$path never reached Access (last status ${code:-none})." >&2
  exit 1
done
