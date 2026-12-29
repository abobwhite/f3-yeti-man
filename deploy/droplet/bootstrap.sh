#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/common.sh"
load_host
exec 9>.deploy.lock
flock -x 9
[[ $EUID == 0 ]] || fail 'Run bootstrap as root'
[[ -r app.env && "$(stat -c '%a' app.env)" == 600 ]] || fail 'Install app.env with mode 0600'
if [[ "$MONGODB_BACKUP_ENABLED" == true ]]; then load_backup; fi
[[ -f mongo.env && -f mongo.key ]] || {
  # Do not interpret a Docker connection failure as an empty host.
  volumes=$(docker volume ls --filter "name=^yeti-${DEPLOYMENT_ENVIRONMENT}_mongo-data$" --format '{{.Name}}')
  if [[ -e mongo.env || -e mongo.key || -n "$volumes" ]]; then
    fail 'Restore the MongoDB credentials for the existing volume'
  fi
  root_password=$(openssl rand -hex 32)
  app_password=$(openssl rand -hex 32)
  backup_password=$(openssl rand -hex 32)
  openssl rand -base64 512 > mongo.key.tmp
  {
    printf 'MONGO_INITDB_ROOT_USERNAME=yeti_admin\n'
    printf 'MONGO_INITDB_ROOT_PASSWORD=%s\n' "$root_password"
    printf 'MONGO_APP_PASSWORD=%s\n' "$app_password"
    printf 'MONGO_BACKUP_PASSWORD=%s\n' "$backup_password"
  } > mongo.env.tmp
  mv mongo.key.tmp mongo.key
  mv mongo.env.tmp mongo.env
}
if [[ -f active-release.env ]]; then
  load_release active-release.env
else
  # Compose validates all service references even when starting only MongoDB.
  export APP_IMAGE=ghcr.io/abobwhite/f3-yeti-man-releases:bootstrap-placeholder
fi
compose up -d --no-recreate mongo
ready=false
for ((attempt=0; attempt<45; attempt++)); do
  if compose exec -T mongo bash -ec '
    mongosh --quiet --host mongo --eval "
      const admin = db.getSiblingDB(\"admin\");
      admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
      admin.runCommand({ connectionStatus: 1 });
      if (!admin.runCommand({ connectionStatus: 1 }).authInfo.authenticatedUsers.length) quit(1);
    "
  ' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 2
done
[[ "$ready" == true ]] || fail 'MongoDB did not become reachable with the configured credentials'
compose exec -T mongo mongosh --quiet --host mongo --eval '
  const admin = db.getSiblingDB("admin");
  admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
  load("/opt/yeti/mongo-init.js");
'
install -m 0644 systemd/*.service systemd/*.timer /etc/systemd/system/
systemctl daemon-reload
if [[ "$MONGODB_BACKUP_ENABLED" == true ]]; then
  systemctl enable --now yeti-backup.timer yeti-backup-freshness.timer
else
  systemctl disable --now yeti-backup.timer yeti-backup-freshness.timer
fi
