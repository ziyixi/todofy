#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the hooks host serves this gateway, and the gateway reaches todofy-core.
set -euo pipefail
host=${TODOFY_HOOKS_HOSTS%%,*}
source=${BUILD_SOURCE_SHA:-${GITHUB_SHA:?}}
test -n "$host"
# shellcheck source=tools/deploy-probes/lookup.sh
source "$(dirname "$0")/../../../tools/deploy-probes/lookup.sh"

# Mail Hero delivers to this host, which Access does not cover: it must answer with this commit's build.
serving() {
  ask -f --max-time 10 "https://$host/health"
  jq -e --arg build "$source" '.build == $build' <<<"$answer" >/dev/null 2>&1
}
waits=0
until serving; do
  if [ "$waits" -ge 9 ]; then
    echo "The hooks host never reported build $source." >&2
    exit 1
  fi
  waits=$((waits + 1))
  sleep 15
done
echo "The hooks host serves $source."

# A wrong password is refused by todofy-core, so its 401 (or its 429) proves that the gateway's binding works. A request
# that timed out or was cut off prints 000 and is tried again like any other answer.
core_status() {
  ask -o /dev/null -w '%{http_code}' --max-time 20 -u ci-probe:wrong "https://$host/api/summary"
  code=$answer
  [ "$code" = 401 ] || [ "$code" = 429 ]
}
waits=0
until core_status; do
  if [ "$waits" -ge 4 ]; then
    echo "The gateway did not reach todofy-core (last status $code)." >&2
    exit 1
  fi
  waits=$((waits + 1))
  sleep 10
done
echo "todofy-core answered $code."
