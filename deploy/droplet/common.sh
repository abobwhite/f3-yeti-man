#!/usr/bin/env bash
fail() { printf 'Yeti Man: %s\n' "$*" >&2; exit 1; }
host_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cd "$host_dir"
umask 077

read_env() {
  local file=$1 line key value allowed name
  shift
  [[ -r "$file" && "$(stat -c '%a' "$file")" =~ ^[46]00$ ]] || fail "Expected a private $file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == '#'* ]] && continue
    [[ "$line" == *=* ]] || fail "Invalid assignment in $file"
    key=${line%%=*}
    value=${line#*=}
    allowed=false
    for name in "$@"; do
      if [[ "$key" == "$name" ]]; then allowed=true; break; fi
    done
    [[ "$allowed" == true ]] || fail "Unexpected setting in $file"
    printf -v "$key" '%s' "$value"
    export "$key"
  done < "$file"
}

load_host() {
  local name
  for name in DEPLOYMENT_ENVIRONMENT YETI_HOST_ID YETI_HOSTNAME SLACK_APP_ID MONGODB_BACKUP_ENABLED; do
    unset "$name"
  done
  read_env host.env DEPLOYMENT_ENVIRONMENT YETI_HOST_ID YETI_HOSTNAME SLACK_APP_ID MONGODB_BACKUP_ENABLED
  [[ ${YETI_HOST_ID:-} =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || fail 'Invalid host ID'
  [[ ${YETI_HOSTNAME:-} =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$ ]] || fail 'Invalid HTTPS hostname'
  [[ ${SLACK_APP_ID:-} =~ ^A[A-Z0-9]+$ ]] || fail 'Invalid Slack app ID'
  [[ ${MONGODB_BACKUP_ENABLED:-} == true || ${MONGODB_BACKUP_ENABLED:-} == false ]] || fail 'Set MONGODB_BACKUP_ENABLED to true or false'
  case ${DEPLOYMENT_ENVIRONMENT:-} in
    staging) export F3_NATION_BASE_URL=https://staging.api.f3nation.com ;;
    production)
      export F3_NATION_BASE_URL=https://api.f3nation.com
      [[ "$MONGODB_BACKUP_ENABLED" == true ]] || fail 'Enable production backups'
      ;;
    *) fail 'Select staging or production' ;;
  esac
}

load_backup() {
  local name
  for name in SPACES_ENDPOINT SPACES_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AGE_RECIPIENT; do
    unset "$name"
  done
  read_env backup.env SPACES_ENDPOINT SPACES_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AGE_RECIPIENT
  [[ ${SPACES_ENDPOINT:-} =~ ^https://[a-z0-9]+\.digitaloceanspaces\.com$ ]] || fail 'Invalid Spaces endpoint'
  [[ ${SPACES_BUCKET:-} =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || fail 'Invalid Spaces bucket'
  [[ ${AGE_RECIPIENT:-} =~ ^age1[0-9a-z]+$ ]] || fail 'Invalid age public recipient'
  [[ -n ${AWS_ACCESS_KEY_ID:-} && -n ${AWS_SECRET_ACCESS_KEY:-} ]] || fail 'Missing Spaces credentials'
  command -v age >/dev/null && command -v aws >/dev/null || fail 'Install age and the AWS CLI'
  age --encrypt --recipient "$AGE_RECIPIENT" </dev/null >/dev/null 2>&1 || fail 'Invalid or unsupported age public recipient'
  export AWS_DEFAULT_REGION=us-east-1 AWS_EC2_METADATA_DISABLED=true AWS_PAGER='' AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
  unset AWS_SESSION_TOKEN AWS_PROFILE
}

compose() {
  docker compose --project-name "yeti-$DEPLOYMENT_ENVIRONMENT" --env-file mongo.env --file compose.yaml "$@"
}

valid_image() {
  [[ $1 =~ ^ghcr\.io/abobwhite/f3-yeti-man(-private|-releases)?@sha256:[a-f0-9]{64}$ && $2 =~ ^[a-f0-9]{40}$ ]]
}

load_release() {
  unset APP_IMAGE APP_REVISION
  read_env "$1" APP_IMAGE APP_REVISION
  valid_image "${APP_IMAGE:-}" "${APP_REVISION:-}" || fail 'Invalid release record'
}
