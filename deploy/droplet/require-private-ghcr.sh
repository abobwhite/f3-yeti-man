#!/usr/bin/env bash
set -euo pipefail
umask 077

image=${1:?Expected a GHCR image reference}
[[ $image == ghcr.io/abobwhite/f3-yeti-man-releases:registry-verification ||
   $image =~ ^ghcr\.io/abobwhite/f3-yeti-man-releases@sha256:[a-f0-9]{64}$ ]] || {
  echo 'Expected the release package seed tag or an exact digest' >&2
  exit 1
}

anonymous_config=$(mktemp -d)
trap 'rm -rf -- "$anonymous_config"' EXIT
printf '{}\n' > "$anonymous_config/config.json"
if docker --config "$anonymous_config" manifest inspect "$image" > "$anonymous_config/response" 2>&1; then
  echo 'GHCR image is accessible anonymously' >&2
  exit 1
fi
if ! grep -Eiq 'denied:|unauthorized:|: unauthorized$|authentication required|403 Forbidden|401 Unauthorized' "$anonymous_config/response"; then
  echo 'Could not confirm that GHCR denies anonymous access' >&2
  exit 1
fi
echo 'GHCR denied anonymous access to the image'
