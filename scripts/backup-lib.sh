#!/usr/bin/env bash
: "${ROOT:?ROOT must be set before sourcing backup-lib.sh}"
BACKUP_FORMAT="agentport-backup" BACKUP_VERSION=2 MAX_ENV_BYTES=1048576 BACKUP_KEEP="${BACKUP_KEEP:-7}" BACKUP_RESTIC_KEEP="${BACKUP_RESTIC_KEEP:-7}"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}" BACKUP_ENV_FILE="${BACKUP_ENV_FILE:-$ROOT/.env}" PG_CLIENT="${PG_CLIENT:-auto}" MAX_RESTORE_BYTES="${MAX_RESTORE_BYTES:-21474836480}"
WORKSPACES_CONTAINER_DIR="${WORKSPACES_CONTAINER_DIR:-/workspaces}" KNOWLEDGE_CONTAINER_DIR="${KNOWLEDGE_CONTAINER_DIR:-/knowledge}"
WS_MODE='' WS_PATH='' WS_SERVICE='' KN_MODE='' KN_PATH='' KN_SERVICE='' STAGED_WS_FILES=0 STAGED_WS_BYTES=0 STAGED_KN=''
M_FORMAT='' M_VERSION='' M_DB_SHA='' M_DB_BYTES='' M_ENV_SHA='' M_ENV_BYTES='' M_WS_SHA='' M_WS_FILES='' M_WS_BYTES='' M_KN_FLAG='' M_KN_SHA='' M_KN_FILES='' M_KN_BYTES=''

log() { printf '%s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
now_ts() { date +%Y%m%d-%H%M%S; }
file_bytes() { wc -c <"$1" | tr -d ' '; }
workspace_file_count() { find "$1" -type f | wc -l | tr -d ' '; }
chmod_tree() { find "$1" -type d -exec chmod 700 {} \; && find "$1" -type f \( -perm -0100 -exec chmod 700 {} \; -o -exec chmod 600 {} \; \); }
compose() { docker compose -f "$ROOT/docker-compose.yml" "$@"; }
compose_available() { command -v docker >/dev/null 2>&1 && compose version >/dev/null 2>&1; }
sha256_file() { command -v sha256sum >/dev/null 2>&1 && sha256sum "$1" | cut -d' ' -f1 || { command -v shasum >/dev/null 2>&1 && shasum -a 256 "$1" | cut -d' ' -f1; } || die "need sha256sum or shasum"; }
dir_metrics() {
  if command -v bun >/dev/null 2>&1; then
    DIR="$1" bun -e 'const fs=require("node:fs"),p=require("node:path"),root=process.env.DIR,files=[];let bytes=0n;const walk=(d,pre)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const rel=pre?`${pre}/${e.name}`:e.name,full=p.join(d,e.name);if(e.isDirectory())walk(full,rel);else if(e.isFile()){files.push(rel);bytes+=BigInt(fs.lstatSync(full).size);}}};walk(root,"");files.sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));const h=new Bun.CryptoHasher("sha256"),buf=Buffer.allocUnsafe(65536);for(const rel of files){h.update(rel);h.update("\0");const fd=fs.openSync(p.join(root,rel),"r");try{for(let n;(n=fs.readSync(fd,buf,0,buf.length,null))>0;)h.update(buf.subarray(0,n));}finally{fs.closeSync(fd);}h.update("\0");}process.stdout.write(`${files.length}\x1f${bytes}\x1f${h.digest("hex")}`);'
    return
  fi
  local tmp sum; tmp="$(mktemp "${TMPDIR:-/tmp}/ws-sha.XXXXXX")"
  (cd "$1" && LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z | while IFS= read -r -d '' f; do printf '%s\0' "${f#./}"; cat "$f"; printf '\0'; done) >"$tmp"
  sum="$(sha256_file "$tmp")"; rm -f "$tmp"; printf '%s\x1f%s\x1f%s' "$(workspace_file_count "$1")" "$(find "$1" -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')" "$sum"
}
env_val_from_file() { local raw sq="'"; raw="$(sed -n "s/^$2=//p" "$1" | tail -n 1)"; case "$raw" in \'*\') raw="${raw#\'}"; raw="${raw%\'}"; raw="${raw//\'\\\'\'/$sq}" ;; *) raw="${raw%\"}"; raw="${raw#\"}"; raw="${raw%\'}"; raw="${raw#\'}" ;; esac; printf '%s' "$raw"; }
load_db_url() {
  ENV_SOURCE="${BACKUP_ENV_FILE:-$ROOT/.env}"
  if [ "${1:-0}" = 1 ]; then [ -f "$ENV_SOURCE" ] || die "env file not found: $ENV_SOURCE (set BACKUP_ENV_FILE)"
  else [ -f "$ENV_SOURCE" ] || [ -n "${DATABASE_URL:-}" ] || die "env file not found: $ENV_SOURCE (set BACKUP_ENV_FILE or export DATABASE_URL)"; fi
  [ -n "${DATABASE_URL:-}" ] || DATABASE_URL="$(env_val_from_file "$ENV_SOURCE" DATABASE_URL)"
  [ -n "$DATABASE_URL" ] || die "DATABASE_URL is empty; export it or set BACKUP_ENV_FILE"
  export DATABASE_URL
}
pg_use_container() { local h s; case "$PG_CLIENT" in container) return 0 ;; host) return 1 ;; esac; command -v "$1" >/dev/null 2>&1 || return 0; h="$("$1" --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"; s="$(compose exec -T postgres postgres --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"; [ -n "$h" ] && [ -n "$s" ] && [ "$h" -lt "$s" ]; }
pg_run() { local b="$1"; shift; if pg_use_container "$b" || ! command -v "$b" >/dev/null 2>&1; then command -v docker >/dev/null 2>&1 || die "$b unavailable: install a PostgreSQL client or start compose"; compose exec -T postgres "$b" "$@"; else "$b" "$@"; fi; }
_pg_backends_once() { pg_run psql -X -A -t -c "select count(*) from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()" "$DATABASE_URL" | tr -d '[:space:]'; }
pg_client_backends() { local out; if out="$(_pg_backends_once)"; then printf '%s' "$out"; return 0; fi; [ "$PG_CLIENT" = auto ] && compose_available || return 1; PG_CLIENT=container; _pg_backends_once; }
_compose_running_service() { for s in api worker; do compose ps --status running -q "$s" 2>/dev/null | grep -q . && { printf '%s' "$s"; return 0; }; done; return 1; }
_first_compose_svc() { local s; s="$(compose config --services 2>/dev/null | grep -xE 'api|worker' | head -1 || true)"; printf '%s' "${s:-api}"; }
_compose_vol() { local v; v="$(compose config --format json 2>/dev/null | KEY="$1" bun -e 'try{const c=JSON.parse(await Bun.stdin.text()),k=process.env.KEY,n=(c.volumes?.[k]||{}).name||(c.name?`${c.name}_${k}`:"");if(n)process.stdout.write(n);}catch{}' 2>/dev/null || true)"; v="${v:-$2}"; docker volume inspect "$v" >/dev/null 2>&1 || return 1; docker volume inspect "$v" --format '{{.Mountpoint}}' 2>/dev/null || true; }
_abs_dir() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s' "$ROOT/$1" ;; esac; }
resolve_workspaces() {
  local allow="${1:-0}" cand mount
  if [ -n "${BACKUP_WORKSPACES_DIR:-}" ]; then
    [ -d "$BACKUP_WORKSPACES_DIR" ] && { WS_MODE=host WS_PATH="$(cd "$BACKUP_WORKSPACES_DIR" && pwd)"; return 0; }
    [ "$allow" = 1 ] && { WS_MODE=host WS_PATH="$BACKUP_WORKSPACES_DIR"; return 0; }
    die "workspaces dir not found: $BACKUP_WORKSPACES_DIR"
  fi
  [ -n "${HOST_WORKSPACES_DIR:-}" ] && [ -d "$HOST_WORKSPACES_DIR" ] && { WS_MODE=host WS_PATH="$(cd "$HOST_WORKSPACES_DIR" && pwd)"; return 0; }
  if compose_available; then
    if WS_SERVICE="$(_compose_running_service)"; then WS_MODE=exec; return 0; fi
    if mount="$(_compose_vol workspaces agentport_workspaces)"; then [ -n "$mount" ] && [ -d "$mount" ] && { WS_MODE=host WS_PATH="$mount"; return 0; }; WS_MODE=run WS_SERVICE="$(_first_compose_svc)"; return 0; fi
  fi
  for cand in "${WORKSPACES_DIR:-}" "$ROOT/data/workspaces"; do [ -n "$cand" ] && [ -d "$cand" ] && { WS_MODE=host WS_PATH="$(cd "$cand" && pwd)"; return 0; }; done
  die "cannot locate workspaces; set BACKUP_WORKSPACES_DIR to the host path of the persistent workspaces volume"
}
resolve_knowledge() {
  local cand="${BACKUP_KNOWLEDGE_DIR:-}" mount
  [ -n "$cand" ] && { KN_MODE=host KN_PATH="$(_abs_dir "$cand")"; return 0; }
  if compose_available && mount="$(_compose_vol knowledgedata agentport_knowledgedata)"; then
    [ -n "$mount" ] && [ -d "$mount" ] && [ -r "$mount" ] && { KN_MODE=host KN_PATH="$mount"; return 0; }
    if KN_SERVICE="$(_compose_running_service)"; then KN_MODE=exec; else KN_MODE=run KN_SERVICE="$(_first_compose_svc)"; fi; return 0
  fi
  cand="${KNOWLEDGE_DIR:-}"; [ -n "$cand" ] || [ ! -f "$BACKUP_ENV_FILE" ] || cand="$(env_val_from_file "$BACKUP_ENV_FILE" KNOWLEDGE_DIR)"
  KN_MODE=host KN_PATH="$(_abs_dir "${cand:-$ROOT/data/knowledge}")"
}
_tar_out() { case "$1" in host) tar -C "$2" -cf - --exclude='./.restore-*' . ;; exec) compose exec -T "$3" tar -C "$4" -cf - --exclude='./.restore-*' . ;; run) compose run --rm --no-deps -T --entrypoint tar "$3" -C "$4" -cf - --exclude='./.restore-*' . ;; *) die "storage not resolved" ;; esac; }
ws_tar_out() { _tar_out "$WS_MODE" "$WS_PATH" "$WS_SERVICE" "$WORKSPACES_CONTAINER_DIR"; }
knowledge_tar_out() { _tar_out "$KN_MODE" "$KN_PATH" "$KN_SERVICE" "$KNOWLEDGE_CONTAINER_DIR"; }
prune_workspaces() { find "$1" -mindepth 2 -maxdepth 2 -type d -name 'run_*' -exec rm -rf {} + 2>/dev/null || true; rm -rf "$1/sandbox-probes"; }
knowledge_file_count() { local sc="if [ ! -d '$KNOWLEDGE_CONTAINER_DIR' ]; then echo 0; exit 0; fi; t=\$(mktemp) || exit 1; find '$KNOWLEDGE_CONTAINER_DIR' -type f >\"\$t\" || { rm -f \"\$t\"; exit 1; }; wc -l <\"\$t\"; rm -f \"\$t\"" l; case "$KN_MODE" in host) [ -d "$KN_PATH" ] || { printf 0; return 0; }; l="$(mktemp "${TMPDIR:-/tmp}/kn-list.XXXXXX")" || return 1; find "$KN_PATH" -type f >"$l" 2>/dev/null || { rm -f "$l"; return 1; }; wc -l <"$l" | tr -d ' '; rm -f "$l" ;; exec) compose exec -T "$KN_SERVICE" sh -c "$sc" | tr -d '[:space:]' ;; run) compose run --rm --no-deps -T --entrypoint sh "$KN_SERVICE" -c "$sc" | tr -d '[:space:]' ;; *) return 1 ;; esac; }
_swap_script() {
  cat <<'SH'
set -eu; umask 077; staging="$ROOT/.restore-staging-$TS"; holding="$ROOT/.restore-holding-$TS"; ok=0; owner=''
if [ "$(id -u)" = 0 ]; then owner="$(stat -c '%u:%g' "$ROOT" 2>/dev/null || stat -f '%u:%g' "$ROOT" 2>/dev/null || true)"; case "$owner" in ''|0:0) owner='1000:1000' ;; esac; fi
fail() {
  ok=1; echo "workspace swap failed: $1" >&2; kept=''
  if [ -f "$staging/.swapped" ]; then while IFS= read -r n; do [ -n "$n" ] || continue; bad=0
    if [ -d "$holding/$n" ]; then for r in "$ROOT/$n"/run_*; do [ -e "$r" ] || continue; mv "$r" "$holding/$n/${r##*/}" 2>/dev/null || { kept="$kept $r"; bad=1; }; done; fi
    [ "$bad" = 0 ] && rm -rf "$ROOT/$n"
  done <"$staging/.swapped"; fi
  for o in "$holding"/*; do [ -e "$o" ] || continue; n=${o##*/}; [ ! -e "$ROOT/$n" ] && mv "$o" "$ROOT/$n" 2>/dev/null || kept="$kept $o"; done
  rm -rf "$staging"; [ -n "$kept" ] && { echo "workspace swap rollback incomplete; old files kept in:$kept" >&2; exit 1; }
  rm -rf "$holding" 2>/dev/null || true; exit 1
}
trap '[ "$ok" = 1 ] || fail "aborted"' EXIT
rm -rf "$staging" "$holding"; mkdir -p "$staging" "$holding"; cp -a "$SRC"/. "$staging"/
find "$staging" -type d -exec chmod 700 {} \;; find "$staging" -type f \( -perm -0100 -exec chmod 700 {} \; -o -exec chmod 600 {} \; \)
[ -z "$owner" ] || { chown "$owner" "$ROOT"; chown -R "$owner" "$staging"; }
for o in "$ROOT"/*; do [ -e "$o" ] || continue; n=${o##*/}; case "$n" in .restore-*) continue ;; esac; mv "$o" "$holding/$n"; done
for x in "$staging"/*; do [ -e "$x" ] || continue; n=${x##*/}; mv "$x" "$ROOT/$n"; printf '%s\n' "$n" >>"$staging/.swapped"; done
for o in "$holding"/*; do [ -d "$o" ] || continue; n=${o##*/}; has=0; for r in "$o"/run_*; do [ -e "$r" ] && { has=1; break; }; done; [ "$has" = 1 ] || continue
  [ -e "$ROOT/$n" ] || { mkdir -p "$ROOT/$n"; [ -z "$owner" ] || chown "$owner" "$ROOT/$n"; printf '%s\n' "$n" >>"$staging/.swapped"; }
  for r in "$o"/run_*; do [ -e "$r" ] && mv "$r" "$ROOT/$n/${r##*/}"; done
done; rm -rf "$staging" "$holding"; ok=1
SH
}
_dir_swap() { local sc ts; sc="$(_swap_script)"; ts="$(now_ts)"; case "$1" in host) mkdir -p "$3"; SRC="$2" ROOT="$3" TS="$ts" sh -c "$sc" ;; run) compose run --rm --no-deps -T -v "$(cd "$2" && pwd):/in:ro" -e "SRC=/in" -e "ROOT=$5" -e "TS=$ts" --entrypoint sh "$4" -c "$sc" ;; *) die "stop api/worker before restoring files ($6 in use)" ;; esac; }
ws_swap() { _dir_swap "$WS_MODE" "$1" "$WS_PATH" "$WS_SERVICE" "$WORKSPACES_CONTAINER_DIR" "workspaces are"; }
knowledge_swap() { _dir_swap "$KN_MODE" "$1" "$2" "$KN_SERVICE" "$KNOWLEDGE_CONTAINER_DIR" "knowledge storage is"; }
write_manifest() {
  local w_f w_b w_s k_f='' k_b='' k_s=''
  IFS=$'\x1f' read -r w_f w_b w_s <<<"$(dir_metrics "$4")"; STAGED_WS_FILES="$w_f" STAGED_WS_BYTES="$w_b"
  [ -z "${6:-}" ] || IFS=$'\x1f' read -r k_f k_b k_s <<<"$(dir_metrics "$6")"
  bun -e 'const fs=require("node:fs"),[f,fmt,ver,ds,db,es,eb,ws,wf,wb,sof,ks,kf,kb,kp]=process.argv.slice(1),m={format:fmt,version:+ver,createdAt:new Date().toISOString(),sourceHost:process.env.HOSTNAME||"",database:{sha256:ds,bytes:+db},env:{sha256:es,bytes:+eb},workspaces:{sha256:ws,files:+wf,bytes:+wb},knowledge:kp==="1"?{sha256:ks,files:+kf,bytes:+kb}:null};if(sof)m.safetyCopyOf=sof;fs.writeFileSync(f,`${JSON.stringify(m,null,2)}\n`,{mode:0o600});' \
    "$1" "$BACKUP_FORMAT" "$BACKUP_VERSION" "$(sha256_file "$2")" "$(file_bytes "$2")" "$(sha256_file "$3")" "$(file_bytes "$3")" "$w_s" "$w_f" "$w_b" "${5:-}" "$k_s" "$k_f" "$k_b" "${6:+1}"
}
stage_backup() {
  local stage="$1" env_src="$2" env_missing="$3" req_ws="$4" inc_kn="$5" safety_of="$6" ctx="$7" kn_files
  pg_run pg_dump --format=custom --no-owner --no-privileges "$DATABASE_URL" >"$stage/database.dump" || die "$ctx database backup failed"
  chmod 600 "$stage/database.dump"
  if [ "$env_missing" = 1 ]; then { printf '%s\n' '# generated by restore.sh'; printf "DATABASE_URL='%s'\n" "${DATABASE_URL//\'/\'\\\'\'}"; } >"$stage/env" && chmod 600 "$stage/env" || die "$ctx config backup failed"
  else install -m 600 "$env_src" "$stage/env" || die "$ctx config backup failed"; fi
  mkdir -p "$stage/workspaces"; ws_tar_out | tar -xf - -C "$stage/workspaces" || die "$ctx workspace backup failed"
  prune_workspaces "$stage/workspaces"; chmod 700 "$stage"; chmod_tree "$stage/workspaces"
  [ "$req_ws" != 1 ] || [ "$(workspace_file_count "$stage/workspaces")" -gt 0 ] || [ "${BACKUP_ALLOW_EMPTY_WORKSPACES:-0}" = 1 ] || die "workspace resolved to an empty directory (mode=$WS_MODE path=$WS_PATH); set BACKUP_WORKSPACES_DIR or BACKUP_ALLOW_EMPTY_WORKSPACES=1"
  STAGED_KN=''
  if [ "$inc_kn" = 1 ]; then
    kn_files="$(knowledge_file_count)" || die "$ctx cannot read knowledge storage"
    if [ "$kn_files" -gt 0 ]; then mkdir -p "$stage/knowledge"; knowledge_tar_out | tar -xf - -C "$stage/knowledge" || die "$ctx knowledge backup failed"; chmod_tree "$stage/knowledge"; STAGED_KN="$stage/knowledge"; fi
  fi
  write_manifest "$stage/manifest.json" "$stage/database.dump" "$stage/env" "$stage/workspaces" "$safety_of" "$STAGED_KN"
}
pack_archive() {
  tar -C "$1" -czf "$2" . || { rm -f "$2"; die "$4 archive creation failed"; }
  gzip -t "$2" || { rm -f "$2"; die "$4 archive integrity check failed"; }
  validate_archive "$2" || { rm -f "$2"; die "$4 archive failed validation"; }
  chmod 600 "$2"; mv "$2" "$3"
}
validate_archive() {
  local archive="$1" list types man fields
  [ -f "$archive" ] || { log "backup not found: $archive"; return 1; }
  case "$archive" in *.sql.gz) log "legacy sql.gz backups are not supported; expected $BACKUP_FORMAT@$BACKUP_VERSION"; return 1 ;; esac
  list="$(mktemp "${TMPDIR:-/tmp}/bak-l.XXXXXX")" types="$(mktemp "${TMPDIR:-/tmp}/bak-t.XXXXXX")" man="$(mktemp "${TMPDIR:-/tmp}/bak-m.XXXXXX")"
  tar -tzf "$archive" >"$list" 2>/dev/null || { rm -f "$list" "$types" "$man"; log "not a readable tar.gz archive: $archive"; return 1; }
  tar -tvzf "$archive" 2>/dev/null | cut -c1 >"$types" || true
  (tar -xzOf "$archive" ./manifest.json >"$man" 2>/dev/null || tar -xzOf "$archive" manifest.json >"$man" 2>/dev/null) || { rm -f "$list" "$types" "$man"; log "archive rejected: manifest.json missing or unreadable"; return 1; }
  fields="$(bun -e 'const [lf,tf,mf,fmt,ver,maxEnv,maxTot]=process.argv.slice(1),rej=m=>{console.error(m);process.exit(1);};const ls=(await Bun.file(lf).text()).split(/\r?\n/).filter(Boolean),ts=(await Bun.file(tf).text()).split(/\r?\n/).filter(Boolean);if(!ls.length||!ts.length)rej("archive is empty");if(ts.some(t=>t!=="-"&&t!=="d"))rej("archive rejected: contains symlink, hardlink or special file");const allow=new Set(["manifest.json","database.dump","env","workspaces","knowledge"]),seen=new Set();for(const raw of ls){if(raw.startsWith("/"))rej(`archive rejected: unsafe member path: ${raw}`);const n=raw.replace(/^\.\//,"").replace(/\/$/,"");if(!n||n===".")continue;if(/[\x00-\x1f\x7f\\]/.test(n)||/(\/\/|\/\.\.\/|\/\.\/)/.test(`/${n}/`)||!allow.has(n.split("/")[0]))rej(`archive rejected: unsafe member path: ${raw}`);if(seen.has(n))rej(`archive rejected: duplicate member: ${n}`);seen.add(n);}if(seen.size>200000)rej("archive rejected: too many members");const has=k=>seen.has(k)||[...seen].some(x=>x.startsWith(`${k}/`));for(const r of ["manifest.json","database.dump","env","workspaces"])if(!has(r))rej(`archive rejected: missing ${r}`);let m;try{m=await Bun.file(mf).json();}catch{rej("archive rejected: manifest.json is not valid JSON");}const sha=v=>typeof v==="string"&&/^[0-9a-f]{64}$/.test(v),ni=v=>Number.isInteger(v)&&v>=0,d=m.database||{},e=m.env||{},w=m.workspaces||{},k=m.knowledge,hk=has("knowledge");if(m.format!==fmt||m.version!==+ver)rej(`archive rejected: unsupported format (expected ${fmt}@${ver})`);if(!sha(d.sha256)||!ni(d.bytes)||!sha(e.sha256)||!ni(e.bytes)||!sha(w.sha256)||!ni(w.files)||!ni(w.bytes))rej("archive rejected: manifest fields are invalid");if(k!==null&&k!==undefined){if(!sha(k.sha256)||!ni(k.files)||!ni(k.bytes))rej("archive rejected: manifest fields are invalid");if(!hk)rej("archive rejected: manifest lists knowledge but archive has no knowledge/");}else if(hk)rej("archive rejected: archive contains knowledge/ but manifest has none");if(d.bytes<=0||e.bytes<=0||e.bytes>+maxEnv)rej("archive rejected: manifest sizes are out of range");const kb=k?k.bytes:0;if(d.bytes+e.bytes+w.bytes+kb>+maxTot)rej(`archive rejected: manifest size exceeds MAX_RESTORE_BYTES (${maxTot})`);process.stdout.write([m.format,m.version,d.sha256,d.bytes,e.sha256,e.bytes,w.sha256,w.files,w.bytes,k?"1":"0",k?k.sha256:"",k?k.files:"",kb].join("\x1f"));' "$list" "$types" "$man" "$BACKUP_FORMAT" "$BACKUP_VERSION" "$MAX_ENV_BYTES" "$MAX_RESTORE_BYTES")" || { rm -f "$list" "$types" "$man"; return 1; }
  rm -f "$list" "$types" "$man"
  IFS=$'\x1f' read -r M_FORMAT M_VERSION M_DB_SHA M_DB_BYTES M_ENV_SHA M_ENV_BYTES M_WS_SHA M_WS_FILES M_WS_BYTES M_KN_FLAG M_KN_SHA M_KN_FILES M_KN_BYTES <<<"$fields"
}
verify_dir() { local f b s; find "$1" -type l | grep -q . && { log "archive rejected: symlink left in $5"; return 1; }; IFS=$'\x1f' read -r f b s <<<"$(dir_metrics "$1")"; [ "$f" = "$2" ] && [ "$b" = "$3" ] && [ "$s" = "$4" ] || { log "archive rejected: $5 content mismatch"; return 1; }; chmod_tree "$1"; }
verify_tree() {
  local db="$1/database.dump" env="$1/env" ws="$1/workspaces" kn="$1/knowledge"
  [ -f "$db" ] && [ -f "$env" ] && [ -d "$ws" ] || { log "archive rejected: expected files are missing after extraction"; return 1; }
  [ "$(sha256_file "$db")" = "$M_DB_SHA" ] && [ "$(file_bytes "$db")" = "$M_DB_BYTES" ] || { log "archive rejected: database.dump mismatch"; return 1; }
  [ "$(sha256_file "$env")" = "$M_ENV_SHA" ] && [ "$(file_bytes "$env")" = "$M_ENV_BYTES" ] || { log "archive rejected: env mismatch"; return 1; }
  verify_dir "$ws" "$M_WS_FILES" "$M_WS_BYTES" "$M_WS_SHA" workspace || return 1
  if [ -n "$M_KN_SHA" ]; then [ -d "$kn" ] || { log "archive rejected: knowledge/ is missing after extraction"; return 1; }; verify_dir "$kn" "$M_KN_FILES" "$M_KN_BYTES" "$M_KN_SHA" knowledge || return 1; fi
  chmod 600 "$db" "$env"
}
