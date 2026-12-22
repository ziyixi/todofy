#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the machine interface answers without an owner login, and the Durable
# Object starts.
set -euo pipefail
host=${PUBLIC_HOST:?}

# A host that is still settling after the deploy (no answer or a 5xx) is asked again 15 s later, at most nine
# times across the three routes; any other answer than the Worker's 401 JSON fails at once.
waits=0
for path in /api/storage/v1/stat /api/storage/v1/list /api/storage/v1/content; do
  while :; do
    answer=$(curl -sS -o /dev/null --max-time 15 --proto '=https' -X POST \
      -w '%{http_code}|%{content_type}|%{redirect_url}' "https://$host$path") || true
    IFS='|' read -r code media location <<<"$answer"
    case "$code" in
      ''|000|5??)
        if [ "$waits" -ge 9 ]; then
          echo "Storage machine route $path: still ${code:-no answer} after 9 waits." >&2
          echo "STORAGE_MACHINE_BOUNDARY_FAILED" >&2
          exit 1
        fi
        waits=$((waits + 1))
        echo "Storage machine route $path: ${code:-no answer}; asking again in 15 s (wait $waits of 9)."
        sleep 15
        continue
        ;;
    esac
    media=${media%%;*}
    if [ "$code" != 401 ] || [ "$media" != application/json ] || [ -n "$location" ]; then
      echo "STORAGE_MACHINE_BOUNDARY_FAILED" >&2
      exit 1
    fi
    echo "Storage machine route: 401 without owner login."
    break
  done
done

# The Worker answers keyless requests itself. A well-formed unknown key reaches the Durable Object, so this one
# request starts it after the deploy, including its first-start schema changes, before any caller does. No
# answer or a 5xx is asked again 15 s later, at most nine times; any other answer than 401 JSON fails at once.
waits=0
while :; do
  answer=$(curl -sS -o /dev/null --max-time 15 --proto '=https' -X POST -H "Authorization: Bearer sto_$(printf '%043d' 0)" \
    -w '%{http_code}|%{content_type}|%{redirect_url}' "https://$host/api/storage/v1/stat") || true
  IFS='|' read -r code media location <<<"$answer"
  case "$code" in
    ''|000|5??)
      if [ "$waits" -ge 9 ]; then
        echo "Storage Durable Object: still ${code:-no answer} after 9 waits." >&2
        echo "STORAGE_OBJECT_START_FAILED" >&2
        exit 1
      fi
      waits=$((waits + 1))
      echo "Storage Durable Object: ${code:-no answer}; asking again in 15 s (wait $waits of 9)."
      sleep 15
      continue
      ;;
  esac
  break
done
media=${media%%;*}
if [ "$code" != 401 ] || [ "$media" != application/json ] || [ -n "$location" ]; then
  echo "STORAGE_OBJECT_START_FAILED" >&2
  exit 1
fi
echo "Storage Durable Object: 401 for an unknown key."
