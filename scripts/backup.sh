#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/backup-lib.sh"

load_db_url 1
ENV_BYTES="$(file_bytes "$ENV_SOURCE")"
[ "$ENV_BYTES" -gt 0 ] && [ "$ENV_BYTES" -le "$MAX_ENV_BYTES" ] || die "env file size out of range (1..$MAX_ENV_BYTES): $ENV_SOURCE"

mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
resolve_workspaces; resolve_knowledge
STAGE="$(mktemp -d "$BACKUP_DIR/.staging.XXXXXX")"; TMP_ARCHIVE=''
trap 'rm -rf "$STAGE"; [ -z "$TMP_ARCHIVE" ] || rm -f "$TMP_ARCHIVE"' EXIT
log "workspaces: $WS_MODE ${WS_PATH:-$WS_SERVICE:$WORKSPACES_CONTAINER_DIR}"
log "knowledge: $KN_MODE ${KN_PATH:-$KN_SERVICE:$KNOWLEDGE_CONTAINER_DIR}"

OTHERS="$(pg_client_backends)" || die "cannot query database; check DATABASE_URL and the postgres service"
[ "${OTHERS:-0}" = 0 ] || log "warning: $OTHERS other database client(s) connected. Stop api/worker for a fully aligned backup."

stage_backup "$STAGE" "$ENV_SOURCE" 0 1 1 '' 'backup'
[ -n "$STAGED_KN" ] && log "knowledge: $(workspace_file_count "$STAGED_KN") files archived" || log "knowledge: no files, manifest records knowledge: null"

TS="$(now_ts)"; OUT="$BACKUP_DIR/$TS.tar.gz"; TMP_ARCHIVE="$BACKUP_DIR/.tmp-$TS.tar.gz"
pack_archive "$STAGE" "$TMP_ARCHIVE" "$OUT" 'backup'; TMP_ARCHIVE=''
log "backup written: $OUT ($(file_bytes "$OUT") bytes, database $(file_bytes "$STAGE/database.dump") bytes, workspaces $STAGED_WS_FILES files / $STAGED_WS_BYTES bytes${STAGED_KN:+, knowledge $(workspace_file_count "$STAGED_KN") files})"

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
