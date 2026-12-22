#!/usr/bin/env bash
# After each release (tools/cloud-release/release.py): Access answers the engine's console host too. Only this Worker's service
# token passes there, so a request without one must get the login page and never reach the engine.
set -euo pipefail
PUBLIC_HOST=${NEWSLETTER_ORIGIN#https://}
PUBLIC_HOST=${PUBLIC_HOST%%/*}
export PUBLIC_HOST
exec bash "$(dirname "$0")/../../tools/deploy-probes/access.sh" /api/newsletter/v1/overview
