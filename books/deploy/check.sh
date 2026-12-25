#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): the converter's door, the one path no login stands before, needs
# its token.
set -euo pipefail
if ! bash "$(dirname "$0")/../../tools/deploy-probes/refuses.sh" POST /api/convert/v1/books:claim; then
  echo "BOOKS_CONVERT_BOUNDARY_FAILED" >&2
  exit 1
fi
