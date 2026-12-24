#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the machine interface answers without an owner login, and the Durable
# Object starts.
set -euo pipefail
refuses="$(dirname "$0")/../../tools/deploy-probes/refuses.sh"

if ! bash "$refuses" --json POST /api/storage/v1/stat /api/storage/v1/list /api/storage/v1/content; then
  echo "STORAGE_MACHINE_BOUNDARY_FAILED" >&2
  exit 1
fi

# The Worker answers keyless requests itself. A well-formed unknown key reaches the Durable Object, so this one
# request starts it after the deploy, including its first-start schema changes, before any caller does.
if ! bash "$refuses" --key "sto_$(printf '%043d' 0)" --json POST /api/storage/v1/stat; then
  echo "STORAGE_OBJECT_START_FAILED" >&2
  exit 1
fi
