#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): an export needs the token.
set -euo pipefail
if ! bash "$(dirname "$0")/../../tools/deploy-probes/refuses.sh" POST /v1/traces; then
  echo "TRACES_INGEST_BOUNDARY_FAILED" >&2
  exit 1
fi
