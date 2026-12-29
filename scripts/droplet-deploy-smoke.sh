#!/usr/bin/env bash
# Exercise the host deploy script without SSH, cloud resources or a running app.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
umask 077
cp "$repo"/deploy/droplet/{common,deploy,require-private-ghcr}.sh "$work/"
cd "$work"
mkdir bin
cat > host.env <<'ENV'
DEPLOYMENT_ENVIRONMENT=staging
MONGODB_BACKUP_ENABLED=false
YETI_HOSTNAME=staging.example.test
YETI_HOST_ID=staging-test
SLACK_APP_ID=AFIXTURE
ENV
cat > bin/docker <<'STUB'
#!/usr/bin/env bash
set -eu
case "$*" in
  '--config '*"manifest inspect "*)
    case "${fixture_registry_mode:-denied}" in
      public) exit 0 ;;
      unavailable) echo 'registry request timed out' >&2; exit 1 ;;
      denied) echo 'Get "https://ghcr.io/v2/abobwhite/f3-yeti-man-releases/manifests/example": unauthorized' >&2; exit 1 ;;
    esac
    ;;
  'image inspect '*)
    if [[ ${fixture_bad_label:-} == true ]]; then printf 'Wrong revision\n'; else printf '%s\n' "$APP_REVISION"; fi
    ;;
  'compose '*"pull app" | 'compose '*"up -d --no-deps proxy") ;;
  'compose '*"up -d --no-deps app") printf '%s\n' "$APP_REVISION" > running ;;
  *)
    echo "Unexpected Docker invocation: $*" >&2
    exit 2
    ;;
esac
STUB
cat > bin/curl <<'STUB'
#!/usr/bin/env bash
set -eu
read -r running < running
if [[ $running == "${fixture_failed_revision:-}" ]]; then exit 22; fi
printf '{"status":"ready","revision":"%s"}\n' "$running"
STUB
cat > bin/sleep <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
chmod +x bin/{docker,curl,sleep}
export PATH="$work/bin:$PATH"
revision=$(printf 'a%.0s' {1..40})
image=ghcr.io/abobwhite/f3-yeti-man-private@sha256:$(printf 'b%.0s' {1..64})
next_revision=$(printf 'c%.0s' {1..40})
next_image=ghcr.io/abobwhite/f3-yeti-man-releases@sha256:$(printf 'd%.0s' {1..64})
deploy() {
  bash deploy.sh staging staging-test staging.example.test AFIXTURE "$@"
}
if deploy "$image" "$revision"; then
  echo 'An unrecorded old-package image deployed' >&2; exit 1
fi
printf 'APP_IMAGE=%s\nAPP_REVISION=%s\n' "$image" "$revision" > active-release.env
printf '%s\n' "$revision" > running
[[ "$(deploy "$image" "$revision")" == "$revision" ]]
[[ ! -e previous-release.env ]]
if bash deploy.sh production staging-test staging.example.test AFIXTURE "$next_image" "$next_revision"; then
  echo 'A mismatched target deployed' >&2; exit 1
fi
for mode in public unavailable; do
  if fixture_registry_mode=$mode deploy "$next_image" "$next_revision"; then
    echo "An unverified image deployed ($mode registry)" >&2
    exit 1
  fi
  [[ "$(cat running)" == "$revision" ]]
done
if fixture_bad_label=true deploy "$next_image" "$next_revision"; then
  echo 'A mismatched image revision deployed' >&2; exit 1
fi
[[ "$(cat running)" == "$revision" ]]
if fixture_failed_revision=$next_revision deploy "$next_image" "$next_revision"; then
  echo 'An unhealthy revision deployed' >&2; exit 1
fi
[[ "$(cat running)" == "$revision" ]]
grep -qx "APP_REVISION=$revision" active-release.env
[[ "$(deploy "$next_image" "$next_revision")" == "$next_revision" ]]
grep -qx "APP_IMAGE=$image" previous-release.env
grep -qx "APP_REVISION=$revision" previous-release.env
[[ "$(deploy "$next_image" "$next_revision")" == "$next_revision" ]]
grep -qx "APP_REVISION=$revision" previous-release.env
[[ "$(deploy "$image" "$revision")" == "$revision" ]]
grep -qx "APP_IMAGE=$next_image" previous-release.env
echo 'Droplet target checks, readiness rollback and release history passed'
