#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/common.sh"
load_host
[[ $# == 6 ]] || fail 'Expected environment, host ID, hostname, Slack app ID, image and revision'
[[ $1 == "$DEPLOYMENT_ENVIRONMENT" && $2 == "$YETI_HOST_ID" && $3 == "$YETI_HOSTNAME" && $4 == "$SLACK_APP_ID" ]] || fail 'Deployment target does not match this host'
valid_image "$5" "$6" || fail 'Invalid image digest or revision'
candidate_image=$5
candidate_revision=$6
exec 9>.deploy.lock
flock -w 120 -x 9 || fail 'Another host operation is in progress'
if [[ $candidate_image != ghcr.io/abobwhite/f3-yeti-man-releases@* ]]; then
  known_release() {
    cmp -s "$1" <(printf 'APP_IMAGE=%s\nAPP_REVISION=%s\n' "$candidate_image" "$candidate_revision")
  }
  known_release active-release.env || known_release previous-release.env ||
    fail 'Earlier packages are only available for recorded rollback releases'
fi

wait_ready() {
  local response
  for ((attempt=0; attempt<24; attempt++)); do
    if response=$(curl --fail --silent --max-time 4 "https://$YETI_HOSTNAME/health/ready") &&
      printf '%s' "$response" | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
    sys.exit(0 if data["status"] == "ready" and data["revision"] == sys.argv[1] else 1)
except (ValueError, KeyError, TypeError):
    sys.exit(1)
' "$APP_REVISION"; then return 0; fi
    sleep 3
  done
  return 1
}

export APP_IMAGE=$candidate_image APP_REVISION=$candidate_revision
# Pull and verify before changing any running container.
compose pull app >&2
if [[ $candidate_image == ghcr.io/abobwhite/f3-yeti-man-releases@* ]]; then
  bash ./require-private-ghcr.sh "$candidate_image" >&2
fi
image_revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$APP_IMAGE")
[[ "$image_revision" == "$APP_REVISION" ]] || fail 'Image label and requested revision differ'
if compose up -d --no-deps proxy >&2 && compose up -d --no-deps app >&2 && wait_ready; then
  if [[ -f active-release.env ]] && ! cmp -s active-release.env <(printf 'APP_IMAGE=%s\nAPP_REVISION=%s\n' "$APP_IMAGE" "$APP_REVISION"); then
    cp active-release.env previous-release.tmp
    mv previous-release.tmp previous-release.env
  fi
  printf 'APP_IMAGE=%s\nAPP_REVISION=%s\n' "$APP_IMAGE" "$APP_REVISION" > active-release.tmp
  mv active-release.tmp active-release.env
  printf '%s\n' "$APP_REVISION"
  exit 0
fi
if [[ -f active-release.env ]]; then
  load_release active-release.env
  compose up -d --no-deps app >&2 && wait_ready || fail 'Deployment failed and previous revision did not recover'
  fail 'Deployment failed and previous revision recovered'
fi
compose stop app >&2
fail 'Initial deployment did not become ready'
