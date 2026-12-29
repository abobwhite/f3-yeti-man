#!/usr/bin/env bash
# Isolated Docker replica sets and local fake object storage. No cloud credentials.
set -euo pipefail
command -v age >/dev/null && command -v age-keygen >/dev/null || { echo 'Install age to run this smoke test' >&2; exit 1; }
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
export fixture_project="yeti-backup-test-$(openssl rand -hex 6)"
export fixture_storage="$work/storage"
export fixture_docker
fixture_docker=$(command -v docker)
cleanup() {
  "$fixture_docker" compose --project-name "$fixture_project" --env-file "$work/mongo.env" --file "$work/compose.yaml" down --volumes >/dev/null 2>&1 || true
  "$fixture_docker" compose --project-name "$fixture_project-restore" --env-file "$work/mongo.env" --file "$work/compose.yaml" down --volumes >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
umask 077
cp "$repo"/deploy/droplet/{compose.yaml,mongo-init.js,Caddyfile,common.sh,backup.sh,backup-freshness.sh} "$work/"
cd "$work"
mkdir bin
cat > bin/docker <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == compose && $2 == --project-name && $3 == yeti-staging ]] || exit 2
shift 3
exec "$fixture_docker" compose --project-name "$fixture_project" "$@"
STUB
cat > bin/aws <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == --endpoint-url && $2 == https://nyc3.digitaloceanspaces.com ]] || exit 2
shift 2
case "$1 $2" in
  's3 cp')
    [[ $4 == s3://fixture-bucket/staging/*.archive.gz.age ]] || exit 2
    [[ ${fixture_fail:-} != upload ]] || exit 1
    cp "$3" "$fixture_storage"
    ;;
  's3api head-object')
    if [[ ${fixture_fail:-} == size ]]; then printf '0\n'; else wc -c < "$fixture_storage" | tr -d ' '; fi
    ;;
  *) exit 2 ;;
esac
STUB
chmod +x bin/{docker,aws}
export PATH="$work/bin:$PATH"
cat > host.env <<'ENV'
DEPLOYMENT_ENVIRONMENT=staging
MONGODB_BACKUP_ENABLED=false
YETI_HOSTNAME=staging.example.test
YETI_HOST_ID=staging-test
SLACK_APP_ID=AFIXTURE
ENV
bash backup.sh
[[ ! -e .last-backup && ! -e "$fixture_storage" ]]
sed -i.bak 's/MONGODB_BACKUP_ENABLED=false/MONGODB_BACKUP_ENABLED=true/' host.env
chmod 600 host.env
if bash backup.sh; then echo 'Enabled backup without settings succeeded' >&2; exit 1; fi
age-keygen -o fixture.agekey >/dev/null 2>&1
recipient=$(age-keygen -y fixture.agekey)
cat > backup.env <<ENV
SPACES_ENDPOINT=https://nyc3.digitaloceanspaces.com
SPACES_BUCKET=fixture-bucket
AWS_ACCESS_KEY_ID=fixture
AWS_SECRET_ACCESS_KEY=fixture
AGE_RECIPIENT=$recipient
ENV
cat > mongo.env <<'ENV'
MONGO_INITDB_ROOT_USERNAME=yeti_admin
MONGO_INITDB_ROOT_PASSWORD=fixtureadmin
MONGO_APP_PASSWORD=fixtureapp
MONGO_BACKUP_PASSWORD=fixturebackup
ENV
cat > active-release.env <<ENV
APP_IMAGE=ghcr.io/abobwhite/f3-yeti-man-releases@sha256:$(printf 'a%.0s' {1..64})
APP_REVISION=$(printf 'b%.0s' {1..40})
ENV
: > app.env
openssl rand -base64 512 > mongo.key
source ./common.sh
load_host
load_release active-release.env
initialize() {
  local project=$1
  shift
  "$fixture_docker" compose --project-name "$project" --env-file mongo.env up -d mongo
  for ((attempt=0; attempt<30; attempt++)); do
    if "$fixture_docker" compose --project-name "$project" --env-file mongo.env exec -T mongo mongosh --quiet --host mongo --eval '
      db.getSiblingDB("admin").auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD);
      load("/opt/yeti/mongo-init.js");
    '; then return 0; fi
    sleep 2
  done
  return 1
}
initialize "$fixture_project"
app_uri='mongodb://yeti_app:fixtureapp@mongo:27017/f3_yeti_staging?replicaSet=rs0'
compose exec -T mongo mongosh --quiet "$app_uri" --eval '
  db.fixture.insertOne({ id: "start" });
  const session = db.getMongo().startSession();
  session.startTransaction();
  session.getDatabase(db.getName()).fixture.insertOne({ id: "transaction" });
  session.commitTransaction();
'
for failure in upload size; do
  if fixture_fail=$failure bash backup.sh; then echo "Backup accepted $failure failure" >&2; exit 1; fi
  [[ ! -e .last-backup ]]
done
bash backup.sh
bash backup-freshness.sh
[[ "$(head -n 1 "$fixture_storage")" == age-encryption.org/v1 ]]
printf '1\n' > .last-backup
if bash backup-freshness.sh; then echo 'Freshness accepted a stale backup' >&2; exit 1; fi
initialize "$fixture_project-restore"
age --decrypt --identity fixture.agekey "$fixture_storage" |
  "$fixture_docker" compose --project-name "$fixture_project-restore" --env-file mongo.env exec -T mongo mongorestore     --uri 'mongodb://yeti_admin:fixtureadmin@mongo:27017/?authSource=admin&replicaSet=rs0' --archive --gzip --oplogReplay
"$fixture_docker" compose --project-name "$fixture_project-restore" --env-file mongo.env exec -T mongo mongosh --quiet "$app_uri" --eval '
  if (db.fixture.countDocuments({ id: "transaction" }) !== 1) quit(1);
'
echo 'Droplet backup, verification failure handling, freshness and encrypted restore passed'
