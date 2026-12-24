#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the Worker answers the host's anonymous half itself. Access ("links")
# covers only /_/*; the rest reaches the Worker (docs/design.md §2, §4): /robots.txt with its own text (200, text/plain,
# "Disallow: /" for every agent), and a key no link uses with the 302 to /_/k/<key> on this host that a private, deleted
# or expired key gets too (the enumeration rule), both with Cache-Control no-store and X-Robots-Tag noindex. A 302 to the
# Access login page means that the Access application covers more than /_/*. Only "no connection" and 5xx are retried
# (10 x 15 s); nothing is followed, and only the path, the status and the media type are printed.
set -euo pipefail
issuer=${ACCESS_ISSUER:?}
host=${PUBLIC_HOST:?}
body="$RUNNER_TEMP/links-probe-body"
# shellcheck source=tools/deploy-probes/lookup.sh
source "$(dirname "$0")/../../tools/deploy-probes/lookup.sh"
for check in '/robots.txt 200' '/some-unknown-key 302'; do
  read -r path want <<<"$check"
  for attempt in $(seq 1 10); do
    rm -f "$body"
    ask -o "$body" \
      -w '%{http_code}|%{content_type}|%{redirect_url}|%header{cache-control}|%header{x-robots-tag}' "https://$host$path"
    IFS='|' read -r code media location cache robots <<<"$answer"
    media=${media%%;*}
    case "$code" in
      ''|000|5??)
        sleep 15
        continue
        ;;
    esac
    if [ "$code" = 302 ] && [[ "$location" == "$issuer/cdn-cgi/access/login/"* ]]; then
      echo "$path: Access answered instead of the Worker: the Access app links covers more than /_/*." >&2
      exit 1
    fi
    if [ "$code" != "$want" ]; then
      echo "$path was answered with $code ${media:-(no media type)}, not $want." >&2
      exit 1
    fi
    if [[ "$cache" != *no-store* ]] || [[ "$robots" != *noindex* ]]; then
      echo "$path: $code without Cache-Control no-store and X-Robots-Tag noindex." >&2
      exit 1
    fi
    if [ "$want" = 200 ]; then
      if [ "$media" != text/plain ] || ! printf 'User-agent: *\nDisallow: /\n' | cmp -s - "$body"; then
        echo "$path: 200 ${media:-(no media type)} is not the Worker's robots.txt." >&2
        exit 1
      fi
    elif [ "$location" != "https://$host/_/k${path}" ]; then
      echo "$path: 302 to somewhere other than this host's /_/k${path}." >&2
      exit 1
    fi
    echo "$path: $code ${media:-(no body)} from the Worker without an Access login (attempt $attempt)."
    continue 2
  done
  echo "$path never reached the Worker (last status ${code:-none})." >&2
  exit 1
done
rm -f "$body"
