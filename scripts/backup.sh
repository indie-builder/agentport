#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/backup-lib.sh"

ENV_SOURCE="${BACKUP_ENV_FILE:-$ROOT/.env}"
[ -f "$ENV_SOURCE" ] || die "env file not found: $ENV_SOURCE (set BACKUP_ENV_FILE)"
[ -n "${DATABASE_URL:-}" ] || DATABASE_URL="$(database_url_from_env_file "$ENV_SOURCE")"
[ -n "$DATABASE_URL" ] || die "DATABASE_URL is empty in $ENV_SOURCE"
export DATABASE_URL

ENV_BYTES="$(file_bytes "$ENV_SOURCE")"
[ "$ENV_BYTES" -gt 0 ] && [ "$ENV_BYTES" -le "$MAX_ENV_BYTES" ] || die "env file size out of range (1..$MAX_ENV_BYTES): $ENV_SOURCE"

mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
resolve_workspaces
STAGE="$(mktemp -d "$BACKUP_DIR/.staging.XXXXXX")"
TMP_ARCHIVE=''
trap 'rm -rf "$STAGE"; [ -z "$TMP_ARCHIVE" ] || rm -f "$TMP_ARCHIVE"' EXIT
log "workspaces: $WS_MODE ${WS_PATH:-$WS_SERVICE:$WORKSPACES_CONTAINER_DIR}"

OTHERS="$(pg_client_backends)" || die "cannot query database; check DATABASE_URL and the postgres service"
[ "${OTHERS:-0}" = 0 ] || log "warning: $OTHERS other database client(s) connected. Stop api/worker for a fully aligned backup."
pg_run pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL" >"$STAGE/database.dump" || die "pg_dump failed; no backup published"
chmod 600 "$STAGE/database.dump"
install -m 600 "$ENV_SOURCE" "$STAGE/env"

mkdir -p "$STAGE/workspaces"
ws_tar_out | tar -xf - -C "$STAGE/workspaces" || die "workspace archive failed; no backup published"
prune_workspaces "$STAGE/workspaces"; chmod 700 "$STAGE"; chmod_tree "$STAGE/workspaces"
WS_FILES="$(workspace_file_count "$STAGE/workspaces")"
[ "$WS_FILES" -gt 0 ] || [ "${BACKUP_ALLOW_EMPTY_WORKSPACES:-0}" = 1 ] || die "workspace resolved to an empty directory (mode=$WS_MODE path=$WS_PATH); set BACKUP_WORKSPACES_DIR or BACKUP_ALLOW_EMPTY_WORKSPACES=1"

resolve_knowledge
KN_DIR=''
log "knowledge: $KN_MODE ${KN_PATH:-$KN_SERVICE:$KNOWLEDGE_CONTAINER_DIR}"
KN_FILES="$(knowledge_file_count)" || die "cannot read knowledge storage; no backup published"
if [ "$KN_FILES" -gt 0 ]; then
  mkdir -p "$STAGE/knowledge"
  knowledge_tar_out | tar -xf - -C "$STAGE/knowledge" || die "knowledge archive failed; no backup published"
  chmod_tree "$STAGE/knowledge"; KN_DIR="$STAGE/knowledge"
  log "knowledge: $KN_FILES files archived"
else
  log "knowledge: no files, manifest records knowledge: null"
fi

write_manifest "$STAGE/manifest.json" "$STAGE/database.dump" "$STAGE/env" "$STAGE/workspaces" '' "$KN_DIR"
TS="$(now_ts)"; OUT="$BACKUP_DIR/$TS.tar.gz"; TMP_ARCHIVE="$BACKUP_DIR/.tmp-$TS.tar.gz"
tar -C "$STAGE" -czf "$TMP_ARCHIVE" . || die "archive creation failed; no backup published"
gzip -t "$TMP_ARCHIVE" || die "archive integrity check failed; no backup published"
validate_archive "$TMP_ARCHIVE" || die "fresh backup failed validation; no backup published"
chmod 600 "$TMP_ARCHIVE"; mv "$TMP_ARCHIVE" "$OUT"; TMP_ARCHIVE=''
log "backup written: $OUT ($(file_bytes "$OUT") bytes, database $(file_bytes "$STAGE/database.dump") bytes, workspaces $WS_FILES files / $(dir_total_bytes "$STAGE/workspaces") bytes${KN_DIR:+, knowledge $(workspace_file_count "$KN_DIR") files})"

ls -1t "$BACKUP_DIR"/*.tar.gz 2>/dev/null | grep -v '/pre-restore-' | tail -n +"$((BACKUP_KEEP + 1))" | while IFS= read -r old; do rm -f "$old"; done || true

if [ -n "${RESTIC_REPOSITORY:-}" ]; then
  command -v restic >/dev/null 2>&1 || die "RESTIC_REPOSITORY is set but restic is not installed; local backup kept at $OUT"
  log "restic: backing up $OUT"
  restic backup --tag "$BACKUP_FORMAT" "$OUT" || die "restic backup failed; local backup kept at $OUT"
  restic forget --tag "$BACKUP_FORMAT" --group-by host --keep-last "$BACKUP_RESTIC_KEEP" --prune || die "restic retention failed; local backup kept at $OUT"
  restic check || die "restic check failed; local backup kept at $OUT"
  log "restic: uploaded, retention applied, repository check passed"
fi
echo "BACKUP OK $OUT"
