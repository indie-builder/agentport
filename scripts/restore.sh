#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$ROOT/scripts/backup-lib.sh"

ARCHIVE='' TARGET_WS='' TARGET_KN='' USAGE="usage: bun run restore <backup.tar.gz> [--target-workspaces <dir>] [--target-knowledge <dir>]"
while [ $# -gt 0 ]; do
  case "$1" in
    --target-workspaces) [ $# -ge 2 ] || die "--target-workspaces needs a directory"; TARGET_WS="$2"; shift 2 ;;
    --target-knowledge) [ $# -ge 2 ] || die "--target-knowledge needs a directory"; TARGET_KN="$2"; shift 2 ;;
    -h|--help) echo "$USAGE" >&2; exit 0 ;;
    *) [ -z "$ARCHIVE" ] || die "unexpected argument: $1"; ARCHIVE="$1"; shift ;;
  esac
done
[ -n "$ARCHIVE" ] || die "$USAGE"
ARCHIVE="$(cd "$(dirname -- "$ARCHIVE")" && pwd)/$(basename -- "$ARCHIVE")"
load_db_url 0

log "validating $ARCHIVE"
validate_archive "$ARCHIVE" || die "restore aborted: archive rejected, nothing changed"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/restore.XXXXXX")" SAFETY_STAGE=''
trap 'rm -rf "$WORK"; [ -z "$SAFETY_STAGE" ] || rm -rf "$SAFETY_STAGE"' EXIT
(ulimit -f "$((MAX_RESTORE_BYTES / 512))" 2>/dev/null || true; tar -xzf "$ARCHIVE" -C "$WORK") || die "extract failed; nothing changed"
verify_tree "$WORK" || die "restore aborted: archive content does not match manifest, nothing changed"

OTHERS="$(pg_client_backends)" || die "cannot query database; check DATABASE_URL and the postgres service"
[ "${RUNNING:-$(compose ps --status running -q api worker 2>/dev/null | grep -c . || true)}" -eq 0 ] || die "api/worker are running; stop them first: docker compose stop api worker"
[ "${OTHERS:-0}" = 0 ] || log "warning: $OTHERS other database client(s) are connected; restore expects api/worker to be stopped."

prep_empty_target() { [ ! -e "$2" ] || [ -d "$2" ] || die "$1 is not a directory: $2"; [ -z "$(ls -A "$2" 2>/dev/null || true)" ] || die "$1 must be empty for a side-by-side verification restore: $2"; mkdir -p "$2"; cd "$2" && pwd; }
if [ -n "$TARGET_WS" ]; then WS_MODE=host WS_PATH="$(prep_empty_target --target-workspaces "$TARGET_WS")"
else resolve_workspaces 1; [ "$WS_MODE" = host ] && mkdir -p "$WS_PATH"; fi
resolve_knowledge; KN_TARGET=''
if [ -n "$TARGET_KN" ]; then KN_MODE=host KN_TARGET="$(prep_empty_target --target-knowledge "$TARGET_KN")"
elif [ -n "$TARGET_WS" ]; then log "knowledge not restored (--target-workspaces verification run); set --target-knowledge to write it"
elif [ "$KN_MODE" = host ]; then KN_TARGET="$KN_PATH"; [ -d "$KN_TARGET" ] && [ -n "$(ls -A "$KN_TARGET" 2>/dev/null || true)" ] && log "warning: knowledge dir $KN_TARGET is not empty; its files will be replaced"
else KN_TARGET="$KNOWLEDGE_CONTAINER_DIR"; fi

ENV_MISSING=0
if [ ! -e "$ENV_SOURCE" ]; then ENV_MISSING=1
elif [ ! -f "$ENV_SOURCE" ] || [ ! -r "$ENV_SOURCE" ] || [ ! -s "$ENV_SOURCE" ]; then die "config is empty or unreadable for the pre-restore safety copy: $ENV_SOURCE (set BACKUP_ENV_FILE)"; fi

STAMP="$(now_ts)" SAFETY="$BACKUP_DIR/pre-restore-$STAMP.tar.gz"
mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"; log "writing pre-restore safety copy: $SAFETY"
SAFETY_STAGE="$(mktemp -d "$BACKUP_DIR/.safety.XXXXXX")"
stage_backup "$SAFETY_STAGE" "$ENV_SOURCE" "$ENV_MISSING" 0 "$([ -z "$TARGET_WS" ] && echo 1 || echo 0)" "$ARCHIVE" 'pre-restore'
pack_archive "$SAFETY_STAGE" "$SAFETY.tmp" "$SAFETY" 'pre-restore safety copy'
rm -rf "$SAFETY_STAGE"; SAFETY_STAGE=''; log "safety copy: $SAFETY"

pg_run pg_restore --list <"$WORK/database.dump" >/dev/null || die "backup database image is unreadable; database unchanged"
log "restoring database"
pg_run pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error --dbname="$DATABASE_URL" <"$WORK/database.dump" || die "database restore failed and was rolled back. safety copy: $SAFETY"

ARCHIVE_DB_URL="$(env_val_from_file "$WORK/env" DATABASE_URL)"
[ -z "$ARCHIVE_DB_URL" ] || [ "$ARCHIVE_DB_URL" = "$DATABASE_URL" ] || log "note: backup's .env points at a different DATABASE_URL than restored target"
if [ -n "$TARGET_WS" ] && [ -z "${RESTORE_ENV_TARGET:-}" ]; then log "config not restored (--target-workspaces verification run); set RESTORE_ENV_TARGET to write it"
else
  ENV_TARGET="${RESTORE_ENV_TARGET:-$ENV_SOURCE}"
  [ ! -e "$ENV_TARGET" ] || { install -m 600 "$ENV_TARGET" "$BACKUP_DIR/pre-restore-$STAMP.env"; log "previous config saved: $BACKUP_DIR/pre-restore-$STAMP.env"; }
  install -m 600 "$WORK/env" "$ENV_TARGET"; log "config restored: $ENV_TARGET"
fi
log "restoring workspaces ($WS_MODE)"; ws_swap "$WORK/workspaces" || die "workspace restore failed; copy from $SAFETY"
if [ -z "$KN_TARGET" ]; then log "knowledge not restored (side-by-side run without --target-knowledge)"
elif [ -d "$WORK/knowledge" ]; then log "restoring knowledge ($KN_TARGET)"; knowledge_swap "$WORK/knowledge" "$KN_TARGET" || die "knowledge restore failed; copy from $SAFETY"
else log "backup has no knowledge/; leaving $KN_TARGET unchanged"; fi
log "applying migrations"
if [ "$PG_CLIENT" = container ] || { compose_available && [ "$PG_CLIENT" = auto ] && case "$DATABASE_URL" in *@postgres:*|*@postgres/*) true ;; *) false ;; esac; }; then
  compose run --rm --no-deps -T api bun packages/db/scripts/migrate.js || die "migrations failed; re-run 'docker compose run --rm --no-deps api bun packages/db/scripts/migrate.js'. safety copy: $SAFETY"
else DATABASE_URL="$DATABASE_URL" bun run --cwd "$ROOT" db:migrate || die "migrations failed; re-run 'bun run db:migrate'. safety copy: $SAFETY"; fi
echo "RESTORE OK $ARCHIVE"
