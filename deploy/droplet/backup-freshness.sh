#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/common.sh"
load_host
[[ "$MONGODB_BACKUP_ENABLED" == true ]] || exit 0
[[ -r .last-backup ]] || fail 'No verified MongoDB backup exists'
read -r last < .last-backup
[[ "$last" =~ ^[1-9][0-9]{0,11}$ ]] || fail 'Invalid backup timestamp'
now=$(date -u +%s)
(( last <= now && now - last <= 86400 )) || fail 'Latest verified MongoDB backup is more than 24 hours old or the clock changed'
