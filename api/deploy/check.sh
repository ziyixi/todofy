#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the addresses programs call, the only ones no login stands before,
# need a program's key. A well-formed unknown one also reaches the Durable Object, which starts there before any caller.
set -euo pipefail
key="pcloud_$(printf '%032d' 0)_$(printf '%043d' 0)"
if ! bash "$(dirname "$0")/../../tools/deploy-probes/refuses.sh" --key "$key" GET \
  /directory /openapi/watch.json /call/watch/api/v1/watches /mcp; then
  echo "PROGRAM_BOUNDARY_FAILED" >&2
  exit 1
fi
