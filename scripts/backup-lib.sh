#!/usr/bin/env bash
: "${ROOT:?ROOT must be set before sourcing backup-lib.sh}"

BACKUP_FORMAT="agentport-backup"
BACKUP_VERSION=2
BACKUP_KEEP="${BACKUP_KEEP:-7}"
BACKUP_RESTIC_KEEP="${BACKUP_RESTIC_KEEP:-7}"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
BACKUP_ENV_FILE="${BACKUP_ENV_FILE:-$ROOT/.env}"
PG_CLIENT="${PG_CLIENT:-auto}"
WORKSPACES_CONTAINER_DIR="${WORKSPACES_CONTAINER_DIR:-/workspaces}"
KNOWLEDGE_CONTAINER_DIR="${KNOWLEDGE_CONTAINER_DIR:-/knowledge}"
MAX_ENV_BYTES=1048576
MAX_RESTORE_BYTES="${MAX_RESTORE_BYTES:-21474836480}"
WS_MODE='' WS_PATH='' WS_SERVICE='' KN_MODE='' KN_PATH='' KN_SERVICE=''
M_FORMAT='' M_VERSION='' M_DB_SHA='' M_DB_BYTES='' M_ENV_SHA='' M_ENV_BYTES='' M_WS_SHA='' M_WS_FILES='' M_WS_BYTES='' M_KN_FLAG='' M_KN_SHA='' M_KN_FILES='' M_KN_BYTES=''

log() { printf '%s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
now_ts() { date +%Y%m%d-%H%M%S; }
file_bytes() { wc -c <"$1" | tr -d ' '; }
workspace_file_count() { find "$1" -type f | wc -l | tr -d ' '; }
dir_total_bytes() {
  if command -v bun >/dev/null 2>&1; then
    DIR="$1" bun -e '
const fs=require("node:fs"),p=require("node:path");
let total=0n;
const walk=d=>{
  for(const e of fs.readdirSync(d,{withFileTypes:true})){
    const full=p.join(d,e.name);
    if(e.isDirectory()) walk(full);
    else if(e.isFile()) total+=BigInt(fs.lstatSync(full).size);
  }
};
walk(process.env.DIR);
process.stdout.write(total.toString());
'
  else
    find "$1" -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' '
  fi
}
chmod_tree() { find "$1" -type d -exec chmod 700 {} \; && find "$1" -type f \( -perm -0100 -exec chmod 700 {} \; -o -exec chmod 600 {} \; \); }
compose() { docker compose -f "$ROOT/docker-compose.yml" "$@"; }
compose_available() { command -v docker >/dev/null 2>&1 && compose version >/dev/null 2>&1; }

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "need sha256sum or shasum"; fi
}

workspaces_sha256() {
  if command -v bun >/dev/null 2>&1; then
    DIR="$1" bun -e '
const fs=require("node:fs"),p=require("node:path");
const root=process.env.DIR,files=[];
const walk=(d,pre)=>{
  for(const e of fs.readdirSync(d,{withFileTypes:true})){
    const rel=pre?`${pre}/${e.name}`:e.name,full=p.join(d,e.name);
    if(e.isDirectory()) walk(full,rel);
    else if(e.isFile()) files.push(rel);
  }
};
walk(root,"");
files.sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b)));
const h=new Bun.CryptoHasher("sha256"),buf=Buffer.allocUnsafe(65536);
for(const rel of files){
  h.update(rel); h.update("\0");
  const fd=fs.openSync(p.join(root,rel),"r");
  try{
    for(let n;(n=fs.readSync(fd,buf,0,buf.length,null))>0;) h.update(buf.subarray(0,n));
  }finally{fs.closeSync(fd);}
  h.update("\0");
}
process.stdout.write(h.digest("hex"));
'
    return
  fi
  local tmp sum
  tmp="$(mktemp "${TMPDIR:-/tmp}/ws-sha.XXXXXX")"
  (cd "$1" && LC_ALL=C find . -type f -print0 | LC_ALL=C sort -z | while IFS= read -r -d '' f; do printf '%s\0' "${f#./}"; cat "$f"; printf '\0'; done) >"$tmp"
  sum="$(sha256_file "$tmp")"; rm -f "$tmp"; printf '%s' "$sum"
}

database_url_from_env_file() {
  local file="${1:-$BACKUP_ENV_FILE}" raw url sq="'"
  raw="$(sed -n 's/^DATABASE_URL=//p' "$file" | tail -n 1)"
  case "$raw" in
    \'*\') url="${raw#\'}"; url="${url%\'}"; url="${url//\'\\\'\'/$sq}" ;;
    *) url="${raw%\"}"; url="${url#\"}"; url="${url%\'}"; url="${url#\'}" ;;
  esac
  printf '%s' "$url"
}

pg_use_container() {
  local bin="$1" host server
  case "$PG_CLIENT" in container) return 0 ;; host) return 1 ;; esac
  command -v "$bin" >/dev/null 2>&1 || return 0
  host="$("$bin" --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
  server="$(compose exec -T postgres postgres --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
  [ -n "$host" ] && [ -n "$server" ] && [ "$host" -lt "$server" ]
}

pg_run() {
  local bin="$1"; shift
  if pg_use_container "$bin" || ! command -v "$bin" >/dev/null 2>&1; then
    command -v docker >/dev/null 2>&1 || die "$bin unavailable: install a PostgreSQL client or start compose"
    compose exec -T postgres "$bin" "$@"
  else "$bin" "$@"; fi
}

_pg_backends_once() {
  pg_run psql -X -A -t -c "select count(*) from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()" "$DATABASE_URL" | tr -d '[:space:]'
}

pg_client_backends() {
  local out
  if out="$(_pg_backends_once)"; then printf '%s' "$out"; return 0; fi
  [ "$PG_CLIENT" = auto ] && compose_available || return 1
  PG_CLIENT=container; _pg_backends_once
}

_compose_running_service() {
  for svc in api worker; do
    compose ps --status running -q "$svc" 2>/dev/null | grep -q . && { printf '%s' "$svc"; return 0; }
  done; return 1
}

_compose_volume_name() {
  local json; json="$(compose config --format json 2>/dev/null)" || return 1
  printf '%s' "$json" | KEY="$1" bun -e 'const c=JSON.parse(await Bun.stdin.text()),k=process.env.KEY,n=(c.volumes?.[k]||{}).name||(c.name?`${c.name}_${k}`:"");if(!n)process.exit(1);process.stdout.write(n);'
}

_first_compose_svc() {
  local s; s="$(compose config --services 2>/dev/null | grep -xE 'api|worker' | head -1 || true)"
  printf '%s' "${s:-api}"
}

resolve_workspaces() {
  local allow_create="${1:-0}" cand vol mount
  if [ -n "${BACKUP_WORKSPACES_DIR:-}" ]; then
    if [ -d "$BACKUP_WORKSPACES_DIR" ]; then WS_MODE=host; WS_PATH="$(cd "$BACKUP_WORKSPACES_DIR" && pwd)"; return 0; fi
    [ "$allow_create" = 1 ] && { WS_MODE=host; WS_PATH="$BACKUP_WORKSPACES_DIR"; return 0; }
    die "workspaces dir not found: $BACKUP_WORKSPACES_DIR"
  fi
  if [ -n "${HOST_WORKSPACES_DIR:-}" ] && [ -d "$HOST_WORKSPACES_DIR" ]; then WS_MODE=host; WS_PATH="$(cd "$HOST_WORKSPACES_DIR" && pwd)"; return 0; fi
  if compose_available; then
    if WS_SERVICE="$(_compose_running_service)"; then WS_MODE=exec; return 0; fi
    vol="$(_compose_volume_name workspaces || true)"; [ -n "$vol" ] || vol="agentport_workspaces"
    if docker volume inspect "$vol" >/dev/null 2>&1; then
      mount="$(docker volume inspect "$vol" --format '{{.Mountpoint}}' 2>/dev/null || true)"
      if [ -n "$mount" ] && [ -d "$mount" ]; then WS_MODE=host; WS_PATH="$mount"; return 0; fi
      WS_MODE=run; WS_SERVICE="$(_first_compose_svc)"; return 0
    fi
  fi
  for cand in "${WORKSPACES_DIR:-}" "$ROOT/data/workspaces"; do
    [ -n "$cand" ] && [ -d "$cand" ] && { WS_MODE=host; WS_PATH="$(cd "$cand" && pwd)"; return 0; }
  done
  die "cannot locate workspaces; set BACKUP_WORKSPACES_DIR to the host path of the persistent workspaces volume"
}

resolve_knowledge() {
  local cand="${BACKUP_KNOWLEDGE_DIR:-}" file vol mount
  if [ -n "$cand" ]; then
    case "$cand" in /*) ;; *) cand="$ROOT/$cand" ;; esac
    KN_MODE=host; KN_PATH="$cand"; return 0
  fi
  if compose_available; then
    vol="$(_compose_volume_name knowledgedata 2>/dev/null || true)"; [ -n "$vol" ] || vol="agentport_knowledgedata"
    if docker volume inspect "$vol" >/dev/null 2>&1; then
      mount="$(docker volume inspect "$vol" --format '{{.Mountpoint}}' 2>/dev/null || true)"
      if [ -n "$mount" ] && [ -d "$mount" ] && [ -r "$mount" ]; then KN_MODE=host; KN_PATH="$mount"; return 0; fi
      if KN_SERVICE="$(_compose_running_service)"; then KN_MODE=exec; else KN_MODE=run; KN_SERVICE="$(_first_compose_svc)"; fi
      return 0
    fi
  fi
  cand="${KNOWLEDGE_DIR:-}"
  if [ -z "$cand" ] && [ -f "$BACKUP_ENV_FILE" ]; then
    cand="$(sed -n 's/^KNOWLEDGE_DIR=//p' "$BACKUP_ENV_FILE" | tail -n 1)"
    cand="${cand%\"}"; cand="${cand#\"}"; cand="${cand%\'}"; cand="${cand#\'}"
  fi
  [ -n "$cand" ] || cand="$ROOT/data/knowledge"
  case "$cand" in /*) ;; *) cand="$ROOT/$cand" ;; esac
  KN_MODE=host; KN_PATH="$cand"
}

_tar_out() {
  local mode="$1" path="$2" svc="$3" cdir="$4"
  case "$mode" in
    host) tar -C "$path" -cf - --exclude='./.restore-*' . ;;
    exec) compose exec -T "$svc" tar -C "$cdir" -cf - --exclude='./.restore-*' . ;;
    run) compose run --rm --no-deps -T --entrypoint tar "$svc" -C "$cdir" -cf - --exclude='./.restore-*' . ;;
    *) die "storage not resolved" ;;
  esac
}
ws_tar_out() { _tar_out "$WS_MODE" "$WS_PATH" "$WS_SERVICE" "$WORKSPACES_CONTAINER_DIR"; }
knowledge_tar_out() { _tar_out "$KN_MODE" "$KN_PATH" "$KN_SERVICE" "$KNOWLEDGE_CONTAINER_DIR"; }
prune_workspaces() { find "$1" -mindepth 2 -maxdepth 2 -type d -name 'run_*' -exec rm -rf {} + 2>/dev/null || true; rm -rf "$1/sandbox-probes"; }

knowledge_file_count() {
  local out list sc="if [ ! -d '$KNOWLEDGE_CONTAINER_DIR' ]; then echo 0; exit 0; fi; t=\$(mktemp) || exit 1; find '$KNOWLEDGE_CONTAINER_DIR' -type f >\"\$t\" || { rm -f \"\$t\"; exit 1; }; wc -l <\"\$t\"; rm -f \"\$t\""
  case "$KN_MODE" in
    host)
      [ -d "$KN_PATH" ] || { printf 0; return 0; }
      list="$(mktemp "${TMPDIR:-/tmp}/kn-list.XXXXXX")" || return 1
      find "$KN_PATH" -type f >"$list" 2>/dev/null || { rm -f "$list"; return 1; }
      out="$(wc -l <"$list" | tr -d ' ')"; rm -f "$list"; printf '%s' "$out" ;;
    exec) out="$(compose exec -T "$KN_SERVICE" sh -c "$sc")" || return 1; printf '%s' "$out" | tr -d '[:space:]' ;;
    run) out="$(compose run --rm --no-deps -T --entrypoint sh "$KN_SERVICE" -c "$sc")" || return 1; printf '%s' "$out" | tr -d '[:space:]' ;;
    *) return 1 ;;
  esac
}

_swap_script() {
  cat <<'SH'
set -eu; umask 077
staging="$ROOT/.restore-staging-$TS"; holding="$ROOT/.restore-holding-$TS"; ok=0; owner=''
if [ "$(id -u)" = 0 ]; then
  owner="$(stat -c '%u:%g' "$ROOT" 2>/dev/null || stat -f '%u:%g' "$ROOT" 2>/dev/null || true)"
  case "$owner" in ''|0:0) owner='1000:1000' ;; esac
fi
fail() {
  ok=1; echo "workspace swap failed: $1" >&2; kept=''
  if [ -f "$staging/.swapped" ]; then
    while IFS= read -r name; do
      [ -n "$name" ] || continue; bad=0
      if [ -d "$holding/$name" ]; then
        for run in "$ROOT/$name"/run_*; do [ -e "$run" ] || continue; mv "$run" "$holding/$name/${run##*/}" 2>/dev/null || { kept="$kept $run"; bad=1; }; done
      fi
      [ "$bad" = 0 ] && rm -rf "$ROOT/$name"
    done <"$staging/.swapped"
  fi
  for old in "$holding"/*; do [ -e "$old" ] || continue; name=${old##*/}; [ ! -e "$ROOT/$name" ] && mv "$old" "$ROOT/$name" 2>/dev/null || kept="$kept $old"; done
  rm -rf "$staging"
  [ -n "$kept" ] && { echo "workspace swap rollback incomplete; old files kept in:$kept" >&2; exit 1; }
  rm -rf "$holding" 2>/dev/null || true; exit 1
}
trap '[ "$ok" = 1 ] || fail "aborted"' EXIT
rm -rf "$staging" "$holding"; mkdir -p "$staging" "$holding"; cp -a "$SRC"/. "$staging"/
find "$staging" -type d -exec chmod 700 {} \;; find "$staging" -type f \( -perm -0100 -exec chmod 700 {} \; -o -exec chmod 600 {} \; \)
[ -z "$owner" ] || { chown "$owner" "$ROOT"; chown -R "$owner" "$staging"; }
for old in "$ROOT"/*; do [ -e "$old" ] || continue; name=${old##*/}; case "$name" in .restore-*) continue ;; esac; mv "$old" "$holding/$name"; done
for new in "$staging"/*; do [ -e "$new" ] || continue; name=${new##*/}; mv "$new" "$ROOT/$name"; printf '%s\n' "$name" >>"$staging/.swapped"; done
for old in "$holding"/*; do
  [ -d "$old" ] || continue; name=${old##*/}; has_run=0
  for run in "$old"/run_*; do [ -e "$run" ] && { has_run=1; break; }; done; [ "$has_run" = 1 ] || continue
  [ -e "$ROOT/$name" ] || { mkdir -p "$ROOT/$name"; [ -z "$owner" ] || chown "$owner" "$ROOT/$name"; printf '%s\n' "$name" >>"$staging/.swapped"; }
  for run in "$old"/run_*; do [ -e "$run" ] && mv "$run" "$ROOT/$name/${run##*/}"; done
done
rm -rf "$staging" "$holding"; ok=1
SH
}

_dir_swap() {
  local mode="$1" src="$2" dest="$3" svc="$4" cdir="$5" label="$6" sc ts
  sc="$(_swap_script)"; ts="$(now_ts)"
  case "$mode" in
    host) mkdir -p "$dest"; SRC="$src" ROOT="$dest" TS="$ts" sh -c "$sc" ;;
    run) compose run --rm --no-deps -T -v "$(cd "$src" && pwd):/in:ro" -e "SRC=/in" -e "ROOT=$cdir" -e "TS=$ts" --entrypoint sh "$svc" -c "$sc" ;;
    *) die "stop api/worker before restoring files ($label in use)" ;;
  esac
}
ws_swap() { _dir_swap "$WS_MODE" "$1" "$WS_PATH" "$WS_SERVICE" "$WORKSPACES_CONTAINER_DIR" "workspaces are"; }
knowledge_swap() { _dir_swap "$KN_MODE" "$1" "$2" "$KN_SERVICE" "$KNOWLEDGE_CONTAINER_DIR" "knowledge storage is"; }

write_manifest() {
  local file="$1" db="$2" envf="$3" ws="$4" safety="${5:-}" kn="${6:-}"
  bun -e '
const fs=require("node:fs"),[f,fmt,ver,ds,db,es,eb,ws,wf,wb,sof,ks,kf,kb,kp]=process.argv.slice(1);
const m={format:fmt,version:+ver,createdAt:new Date().toISOString(),sourceHost:process.env.HOSTNAME||"",database:{sha256:ds,bytes:+db},env:{sha256:es,bytes:+eb},workspaces:{sha256:ws,files:+wf,bytes:+wb},knowledge:kp==="1"?{sha256:ks,files:+kf,bytes:+kb}:null};
if(sof)m.safetyCopyOf=sof; fs.writeFileSync(f,`${JSON.stringify(m,null,2)}\n`,{mode:0o600});
' "$file" "$BACKUP_FORMAT" "$BACKUP_VERSION" "$(sha256_file "$db")" "$(file_bytes "$db")" "$(sha256_file "$envf")" "$(file_bytes "$envf")" \
    "$(workspaces_sha256 "$ws")" "$(workspace_file_count "$ws")" "$(dir_total_bytes "$ws")" "$safety" \
    "${kn:+$(workspaces_sha256 "$kn")}" "${kn:+$(workspace_file_count "$kn")}" "${kn:+$(dir_total_bytes "$kn")}" "${kn:+1}"
}

is_sha256() { [ "${#1}" -eq 64 ] && case "$1" in *[!0-9a-f]*) return 1 ;; esac; }

normalize_member() {
  local n="$1"
  case "$n" in /*) return 1 ;; ./*) n="${n#./}" ;; esac
  [ -z "$n" ] || [ "$n" = "." ] && return 0
  n="${n%/}"; [ -n "$n" ] || return 0
  case "$n" in *[[:cntrl:]]*|*'\\'*) return 1 ;; esac
  case "/$n/" in *//*|*/../*|*/./*) return 1 ;; esac
  case "${n%%/*}" in manifest.json|database.dump|env|workspaces|knowledge) printf '%s' "$n" ;; *) return 1 ;; esac
}

validate_archive() {
  local archive="$1" list types norm man fields has_kn=0 dup bad
  [ -f "$archive" ] || { log "backup not found: $archive"; return 1; }
  case "$archive" in *.sql.gz) log "legacy sql.gz backups are not supported; expected $BACKUP_FORMAT@$BACKUP_VERSION"; return 1 ;; esac
  list="$(mktemp "${TMPDIR:-/tmp}/bak-l.XXXXXX")"; types="$(mktemp "${TMPDIR:-/tmp}/bak-t.XXXXXX")"
  norm="$(mktemp "${TMPDIR:-/tmp}/bak-n.XXXXXX")"; man="$(mktemp "${TMPDIR:-/tmp}/bak-m.XXXXXX")"
  _rej() { rm -f "$list" "$types" "$norm" "$man"; log "$1"; return 1; }
  tar -tzf "$archive" >"$list" 2>/dev/null || { _rej "not a readable tar.gz archive: $archive"; return 1; }
  tar -tvzf "$archive" 2>/dev/null | cut -c1 >"$types" || true
  [ -s "$list" ] && [ -s "$types" ] || { _rej "archive is empty: $archive"; return 1; }
  grep -Ev '^[-d]$' "$types" >/dev/null 2>&1 && { _rej "archive rejected: contains symlink, hardlink or special file"; return 1; }
  while IFS= read -r member; do
    bad="$(normalize_member "$member")" || { _rej "archive rejected: unsafe member path: $member"; return 1; }
    [ -z "$bad" ] || printf '%s\n' "$bad" >>"$norm"
  done <"$list"
  [ "$(wc -l <"$norm" | tr -d ' ')" -le 200000 ] || { _rej "archive rejected: too many members"; return 1; }
  dup="$(sort "$norm" | uniq -d | head -1)"; [ -z "$dup" ] || { _rej "archive rejected: duplicate member: $dup"; return 1; }
  for m in manifest.json database.dump env workspaces; do
    grep -qx "$m" "$norm" || grep -q "^$m/" "$norm" || { _rej "archive rejected: missing $m"; return 1; }
  done
  (tar -xzOf "$archive" ./manifest.json >"$man" 2>/dev/null || tar -xzOf "$archive" manifest.json >"$man" 2>/dev/null) || { _rej "archive rejected: manifest.json missing or unreadable"; return 1; }
  fields="$(bun -e 'const m=await Bun.file(process.argv[1]).json(),s=v=>typeof v==="string"?v:"",n=v=>Number.isInteger(v)&&v>=0?String(v):"",d=m.database||{},e=m.env||{},w=m.workspaces||{},kf=m.knowledge===undefined?"":m.knowledge===null?"0":"1",k=m.knowledge||{};process.stdout.write([s(m.format),n(m.version),s(d.sha256),n(d.bytes),s(e.sha256),n(e.bytes),s(w.sha256),n(w.files),n(w.bytes),kf,s(k.sha256),n(k.files),n(k.bytes)].join("\u001f"));' "$man" 2>/dev/null)" || { _rej "archive rejected: manifest.json is not valid JSON"; return 1; }
  grep -q '^knowledge' "$norm" && has_kn=1
  rm -f "$list" "$types" "$norm" "$man"
  IFS=$'\x1f' read -r M_FORMAT M_VERSION M_DB_SHA M_DB_BYTES M_ENV_SHA M_ENV_BYTES M_WS_SHA M_WS_FILES M_WS_BYTES M_KN_FLAG M_KN_SHA M_KN_FILES M_KN_BYTES <<<"$fields"
  [ "$M_FORMAT" = "$BACKUP_FORMAT" ] && [ "$M_VERSION" = "$BACKUP_VERSION" ] || { log "archive rejected: unsupported format (expected $BACKUP_FORMAT@$BACKUP_VERSION)"; return 1; }
  is_sha256 "$M_DB_SHA" && is_sha256 "$M_ENV_SHA" && is_sha256 "$M_WS_SHA" && [ -n "$M_DB_BYTES" ] && [ -n "$M_ENV_BYTES" ] && [ -n "$M_WS_FILES" ] && [ -n "$M_WS_BYTES" ] || { log "archive rejected: manifest fields are invalid"; return 1; }
  if [ "$M_KN_FLAG" = 1 ]; then
    is_sha256 "$M_KN_SHA" && [ -n "$M_KN_FILES" ] && [ -n "$M_KN_BYTES" ] || { log "archive rejected: manifest fields are invalid"; return 1; }
    [ "$has_kn" = 1 ] || { log "archive rejected: manifest lists knowledge but archive has no knowledge/"; return 1; }
  else
    M_KN_SHA='' M_KN_FILES='' M_KN_BYTES=0
    [ "$has_kn" = 0 ] || { log "archive rejected: archive contains knowledge/ but manifest has none"; return 1; }
  fi
  [ "$M_DB_BYTES" -gt 0 ] && [ "$M_ENV_BYTES" -gt 0 ] && [ "$M_ENV_BYTES" -le "$MAX_ENV_BYTES" ] || { log "archive rejected: manifest sizes are out of range"; return 1; }
  [ "$((M_DB_BYTES + M_ENV_BYTES + M_WS_BYTES + M_KN_BYTES))" -le "$MAX_RESTORE_BYTES" ] || { log "archive rejected: manifest size exceeds MAX_RESTORE_BYTES ($MAX_RESTORE_BYTES)"; return 1; }
}

verify_dir() {
  local dir="$1" files="$2" bytes="$3" sha="$4" label="$5"
  find "$dir" -type l | grep -q . && { log "archive rejected: symlink left in $label"; return 1; }
  [ "$(workspace_file_count "$dir")" = "$files" ] || { log "archive rejected: $label file count mismatch"; return 1; }
  [ "$(dir_total_bytes "$dir")" = "$bytes" ] || { log "archive rejected: $label size mismatch"; return 1; }
  [ "$(workspaces_sha256 "$dir")" = "$sha" ] || { log "archive rejected: $label content checksum mismatch"; return 1; }
  chmod_tree "$dir"
}

verify_tree() {
  local db="$1/database.dump" env="$1/env" ws="$1/workspaces" kn="$1/knowledge"
  [ -f "$db" ] && [ -f "$env" ] && [ -d "$ws" ] || { log "archive rejected: expected files are missing after extraction"; return 1; }
  [ "$(sha256_file "$db")" = "$M_DB_SHA" ] && [ "$(file_bytes "$db")" = "$M_DB_BYTES" ] || { log "archive rejected: database.dump mismatch"; return 1; }
  [ "$(sha256_file "$env")" = "$M_ENV_SHA" ] && [ "$(file_bytes "$env")" = "$M_ENV_BYTES" ] || { log "archive rejected: env mismatch"; return 1; }
  verify_dir "$ws" "$M_WS_FILES" "$M_WS_BYTES" "$M_WS_SHA" workspace || return 1
  if [ -n "$M_KN_SHA" ]; then
    [ -d "$kn" ] || { log "archive rejected: knowledge/ is missing after extraction"; return 1; }
    verify_dir "$kn" "$M_KN_FILES" "$M_KN_BYTES" "$M_KN_SHA" knowledge || return 1
  fi
  chmod 600 "$db" "$env"
}
