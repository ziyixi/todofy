#!/usr/bin/env bash
# Sourced by the probes of this folder and by an app's own deploy/check.sh, never run alone.
# The runner's own resolver first. On an app's first release it may be asked before the name exists and then answers
# "no such name" for minutes, so each failed lookup (curl's exit 6) goes on to the next one, asked later.
resolvers=('' https://cloudflare-dns.com/dns-query https://dns.google/dns-query)
resolver=0

# ask <curl options> <url>: one request; `answer` is what -w printed. curl may give up before the answer is complete, for
# example when a 302's headers arrived but its body stalled until --max-time: that is no answer, so it reads 000.
# shellcheck disable=SC2034 # the script that sources this file reads `answer`
ask() {
  local status=0 options=(-sS --max-time 15 --proto '=https')
  if [ -n "${resolvers[resolver]}" ]; then options+=(--doh-url "${resolvers[resolver]}"); fi
  answer=$(curl "${options[@]}" "$@" 2>/dev/null) || status=$?
  if [ "$status" -ne 0 ]; then answer=000; fi
  if [ "$status" -eq 6 ]; then resolver=$(((resolver + 1) % ${#resolvers[@]})); fi
}
