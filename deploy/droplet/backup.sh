#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/common.sh"
load_host
[[ "$MONGODB_BACKUP_ENABLED" == true ]] || exit 0
load_backup
load_release active-release.env
exec 9>.backup.lock
flock -n -x 9 || fail 'A backup is already running'
read -r started timestamp < <(date -u "+%s %Y%m%dT%H%M%SZ")
archive=$(mktemp "$host_dir/.backup.XXXXXXXX")
trap 'rm -f -- "$archive"' EXIT
# Credentials are passed in a temporary config inside the MongoDB container.
compose exec -T mongo bash -ec '
  umask 077
  config=$(mktemp /dev/shm/yeti-dump.XXXXXXXX)
  trap "rm -f -- \"\$config\"" EXIT
  printf "uri: mongodb://yeti_backup:%s@mongo:27017/?authSource=admin&replicaSet=rs0\n" "$MONGO_BACKUP_PASSWORD" > "$config"
  mongodump --config "$config" --archive --gzip --oplog
' | age --encrypt --recipient "$AGE_RECIPIENT" --output "$archive"
nonce=$(openssl rand -hex 16)
key="$DEPLOYMENT_ENVIRONMENT/$timestamp-$nonce.archive.gz.age"
size=$(stat -c '%s' "$archive")
(( size > 0 )) || fail 'Encrypted archive is empty'
aws --endpoint-url "$SPACES_ENDPOINT" s3 cp "$archive" "s3://$SPACES_BUCKET/$key" --only-show-errors
remote_size=$(aws --endpoint-url "$SPACES_ENDPOINT" s3api head-object --bucket "$SPACES_BUCKET" --key "$key" --query ContentLength --output text)
[[ "$size" == "$remote_size" ]] || fail 'Uploaded backup size could not be verified'
printf '%s\n' "$started" > .last-backup.tmp
mv .last-backup.tmp .last-backup
printf 'Verified encrypted backup %s (%s bytes)\n' "$key" "$size"
