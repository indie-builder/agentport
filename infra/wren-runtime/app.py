# Trusted single-machine/container-internal service: no request authentication, credentials travel over plaintext internal HTTP, never expose publicly.
import atexit, base64, datetime, decimal, hashlib, importlib.util, json, math, os, re, shutil, subprocess, sys, tempfile, threading, time
from collections import OrderedDict, deque
from contextlib import contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version
from pathlib import Path, PurePosixPath
from urllib.parse import parse_qsl, unquote, urlsplit

import yaml
try:
    import pyarrow as pa
except ImportError:
    pa = None

MAX_BODY_BYTES, LOG_TAIL_CHARS, BUILD_TIMEOUT_SECONDS = 20 * 1024 * 1024, 8000, 180
DEFAULT_MAX_ROWS, MAX_ROWS, MAX_COLUMNS, MAX_REFLECT_TABLES = 500, 10_000, 200, 200
DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS = 30, 1, 120
MAX_CONCURRENCY = max(1, int(os.environ.get("WREN_MAX_CONCURRENCY", "16")))
ENGINE_CACHE_MAX = max(0, int(os.environ.get("WREN_ENGINE_CACHE_MAX", "16")))
ENGINE_CACHE_TTL_SECONDS = max(0.0, float(os.environ.get("WREN_ENGINE_CACHE_TTL_SECONDS", "300")))
MDL_CACHE_MAX = max(0, int(os.environ.get("WREN_MDL_CACHE_MAX", "32")))
_NO_CONN_KEY = "no-connection"
REQUEST_SEM = threading.BoundedSemaphore(MAX_CONCURRENCY)

SYSTEM_SCHEMAS = frozenset({"information_schema", "pg_catalog", "mysql", "performance_schema", "sys", "system"})
DUCKDB_SYSTEM_CATALOGS = frozenset({"system", "temp"})
ALLOWED_POSTGRES_URL_PARAMS = frozenset({"sslmode", "connect_timeout", "application_name"})
SECRET_HINTS = ("password", "secret", "token", "credential", "connection_url", "connectionurl", "dsn", "access_key", "private_key")

_DRIVER_CHECKS = {
    "athena": "pyathena",
    "bigquery": "google.cloud.bigquery",
    "canner": "psycopg",
    "clickhouse": "clickhouse_connect",
    "databricks": "databricks.sql",
    "datafusion": "wren_core",
    "doris": "MySQLdb",
    "duckdb": "duckdb",
    "gcs_file": "duckdb",
    "local_file": "duckdb",
    "minio_file": "duckdb",
    "mssql": "pyodbc",
    "mysql": "MySQLdb",
    "oracle": "oracledb",
    "pinot": "httpx",
    "postgres": "psycopg",
    "redshift": "redshift_connector",
    "s3_file": "duckdb",
    "snowflake": "snowflake.connector",
    "spark": "pyspark",
    "starrocks": "MySQLdb",
    "trino": "trino",
}

logger = None
with suppress(Exception):
    from loguru import logger
    logger.remove()
    logger.add(sys.stderr, level="WARNING")


_SENSITIVE_EXACT_FIELDS = None
_SENSITIVE_FIELDS_LOCK = threading.Lock()


def _get_sensitive_exact_fields():
    global _SENSITIVE_EXACT_FIELDS
    if _SENSITIVE_EXACT_FIELDS is not None:
        return _SENSITIVE_EXACT_FIELDS
    with _SENSITIVE_FIELDS_LOCK:
        if _SENSITIVE_EXACT_FIELDS is not None:
            return _SENSITIVE_EXACT_FIELDS
        exact = set()
        with suppress(Exception):
            from wren.model import field_registry as fr
            for ds in fr.get_datasource_options():
                for variant in fr.get_variants(ds) or [None]:
                    for field in fr.get_fields(ds, variant=variant):
                        if field.sensitive:
                            exact.add(field.name.lower())
                            if field.alias:
                                exact.add(field.alias.lower())
        _SENSITIVE_EXACT_FIELDS = frozenset(exact)
        return _SENSITIVE_EXACT_FIELDS


def _log_err(error, log="", truncated=False):
    return {"ok": False, "log": log, "logTruncated": truncated, "error": error}


def _collect_secrets(value, key=""):
    if isinstance(value, dict):
        return [s for k, v in value.items() for s in _collect_secrets(v, k)]
    if isinstance(value, list):
        return [s for v in value for s in _collect_secrets(v, key)]
    kl = key.lower()
    if isinstance(value, str) and (kl in _get_sensitive_exact_fields() or any(h in kl for h in SECRET_HINTS)):
        secrets = [value]
        if kl in ("connection_url", "connectionurl", "dsn"):
            with suppress(ValueError):
                if pwd := urlsplit(value).password:
                    secrets.extend([pwd, *([dec] if (dec := unquote(pwd)) != pwd else [])])
        return secrets
    return []


def _scrub(text, *values):
    hex_ci = lambda b: "".join(d if d.isdigit() else f"[{d.lower()}{d}]" for d in f"{b:02X}")
    all_secrets = {s for v in values for s in _collect_secrets(v) if s}
    for secret in sorted(all_secrets, key=len, reverse=True):
        bases = {secret, json.dumps(secret)[1:-1], json.dumps(secret, ensure_ascii=False)[1:-1], repr(secret)[1:-1]}
        for variant in sorted({v for b in bases for v in (b, b.replace("/", "\\/")) if v}, key=len, reverse=True):
            text = text.replace(variant, "******")
        pat = "".join(f"(?:{''.join(f'%{hex_ci(b)}' for b in ch.encode('utf-8'))}|{re.escape(ch)})" for ch in secret)
        text = re.sub(pat, "******", text)
    return text


def _validation_error_text(exc, connection):
    errors = exc.errors(include_input=False, include_url=False)
    parts = [f"{'.'.join(str(p) for p in e.get('loc', ())) or '<root>'}: {e.get('type', 'invalid')}" for e in errors]
    return _scrub("; ".join(parts), connection)[:2000] or "connection validation failed"


def _log_exception(exc, value):
    if logger is not None:
        with suppress(Exception):
            logger.warning(_scrub(f"{type(exc).__name__}: {exc}", value)[:4000])


def _parse_datasource(raw):
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("datasource must be a non-empty string")
    from wren.model.data_source import DataSource
    try:
        return DataSource(raw.strip().lower())
    except ValueError as exc:
        raise ValueError(f"unsupported datasource: {raw}") from exc


def _parse_timeout(raw):
    if raw is None:
        return DEFAULT_TIMEOUT_SECONDS
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not math.isfinite(raw):
        raise ValueError("timeoutSeconds must be a finite number")
    return max(MIN_TIMEOUT_SECONDS, min(MAX_TIMEOUT_SECONDS, int(raw)))


def _parse_properties(raw):
    if raw is not None and (
        not isinstance(raw, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in raw.items())
    ):
        raise ValueError("properties must map strings to strings")
    return raw


def _parse_nonneg_int(raw, name):
    if raw is not None and (isinstance(raw, bool) or not isinstance(raw, int) or raw < 0):
        raise ValueError(f"{name} must be a non-negative integer")
    return raw


def _validate_manifest_ref_sql(manifest_data, source):
    from wren.mdl.cte_rewriter import get_sqlglot_dialect
    from wren.read_only import validate_read_only_query

    models = manifest_data.get("models")
    if not isinstance(models, list):
        return
    dialect = get_sqlglot_dialect(source)
    for model in models:
        if not isinstance(model, dict):
            continue
        ref_sql = model.get("refSql") if "refSql" in model else model.get("ref_sql")
        if ref_sql is None:
            continue
        if not isinstance(ref_sql, str):
            raise ValueError("model refSql must be a string")
        if ref_sql.strip():
            validate_read_only_query(ref_sql, dialect)


def _collect_rlac_properties(manifest_data):
    props = {}
    for model in manifest_data.get("models") or []:
        if not isinstance(model, dict):
            continue
        for ctrl in model.get("rowLevelAccessControls") or []:
            if not isinstance(ctrl, dict):
                continue
            for req in ctrl.get("requiredProperties") or []:
                name = req.get("name") if isinstance(req, dict) else (req if isinstance(req, str) else None)
                if isinstance(name, str) and name.strip():
                    props[name.strip()] = "NULL"
    return props


class _MdlCache:
    def __init__(self, max_size):
        self._max_size = max_size
        self._lock = threading.Lock()
        self._entries = OrderedDict()

    def get(self, key):
        if self._max_size <= 0:
            return None
        with self._lock:
            entry = self._entries.get(key)
            if entry is not None:
                self._entries.move_to_end(key)
            return entry

    def put(self, key, value):
        if self._max_size <= 0:
            return
        with self._lock:
            self._entries[key] = value
            self._entries.move_to_end(key)
            while len(self._entries) > self._max_size:
                self._entries.popitem(last=False)


class _EngineCache:
    def __init__(self, max_size, ttl_seconds):
        self._max_size = max_size
        self._ttl = ttl_seconds
        self._lock = threading.Lock()
        self._closed = False
        self._lru = OrderedDict()
        self._idle_by_key = {}

    def _pop_expired_locked(self, now):
        to_close = []
        while self._lru:
            entry_id, (key, engine, last_used) = next(iter(self._lru.items()))
            if now - last_used < self._ttl:
                break
            del self._lru[entry_id]
            bucket = self._idle_by_key[key]
            bucket.popleft()
            if not bucket:
                del self._idle_by_key[key]
            to_close.append(engine)
        return to_close

    @staticmethod
    def _close_engines(engines):
        for engine in engines:
            with suppress(Exception):
                engine.close()

    def checkout(self, key):
        if self._max_size <= 0 or self._ttl <= 0:
            return None
        now = time.monotonic()
        with self._lock:
            to_close = self._pop_expired_locked(now)
            engine = None
            if not self._closed and (bucket := self._idle_by_key.get(key)):
                engine = bucket.pop()
                del self._lru[id(engine)]
                if not bucket:
                    del self._idle_by_key[key]
        if to_close:
            self._close_engines(to_close)
        return engine

    def checkin(self, key, engine, healthy=True):
        if not healthy or self._max_size <= 0 or self._ttl <= 0:
            self._close_engines([engine])
            return
        now = time.monotonic()
        with self._lock:
            if self._closed:
                to_close = [engine]
            else:
                to_close = self._pop_expired_locked(now)
                self._lru[id(engine)] = (key, engine, now)
                bucket = self._idle_by_key.get(key)
                if bucket is None:
                    bucket = deque()
                    self._idle_by_key[key] = bucket
                bucket.append(engine)
                while len(self._lru) > self._max_size:
                    _, (ev_key, ev_engine, _) = self._lru.popitem(last=False)
                    ev_bucket = self._idle_by_key[ev_key]
                    ev_bucket.popleft()
                    if not ev_bucket:
                        del self._idle_by_key[ev_key]
                    to_close.append(ev_engine)
        if to_close:
            self._close_engines(to_close)

    def close_all(self):
        with self._lock:
            self._closed = True
            to_close = [engine for _, engine, _ in self._lru.values()]
            self._lru.clear()
            self._idle_by_key.clear()
        if to_close:
            self._close_engines(to_close)


_MDL_CACHE = _MdlCache(MDL_CACHE_MAX)
_ENGINE_CACHE = _EngineCache(ENGINE_CACHE_MAX, ENGINE_CACHE_TTL_SECONDS)
atexit.register(_ENGINE_CACHE.close_all)


def _extract_model_names(manifest_data):
    names = set()
    for key in ("models", "views"):
        items = manifest_data.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, dict) and isinstance(item.get("name"), str):
                names.add(item["name"])
    return frozenset(names)


def _get_mdl_entry(raw, source=None):
    if not isinstance(raw, str) or not raw:
        raise ValueError("mdlManifest must be a non-empty string")
    raw_bytes = raw.encode("utf-8")
    mdl_hash = hashlib.sha256(raw_bytes).hexdigest()
    cache_key = (mdl_hash, source.value if source is not None else "")
    if (cached := _MDL_CACHE.get(cache_key)) is not None:
        return cached
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError("mdlManifest must be valid JSON") from exc
    if not isinstance(parsed, dict):
        raise ValueError("mdlManifest must be a JSON object")
    if source is not None:
        _validate_manifest_ref_sql(parsed, source)
    entry = (mdl_hash, base64.b64encode(raw_bytes).decode("ascii"), _extract_model_names(parsed))
    _MDL_CACHE.put(cache_key, entry)
    return entry


def _check_local_file_paths(source, conn):
    from wren.model.data_source import DataSource
    if source not in (DataSource.duckdb, DataSource.local_file, DataSource.datafusion):
        return
    root_env = os.environ.get("WREN_LOCAL_FILE_ROOT", "").strip()
    allowed_root = Path(root_env).resolve() if root_env else None
    path_keys = [k for k in ("url", "source", "path") if k in conn]
    values = [conn[k] for k in path_keys]
    if allowed_root is not None and not path_keys and source in (DataSource.duckdb, DataSource.local_file):
        values = ["/"]
    for val in values:
        if not isinstance(val, str):
            continue
        if "\x00" in val:
            raise ValueError("invalid local file path: null byte not allowed")
        if ".." in val.replace("\\", "/").split("/"):
            msg = "local file path outside allowed root: '..' traversal not allowed" if allowed_root else "invalid local file path: '..' traversal not allowed"
            raise ValueError(msg)
        if allowed_root is not None and not Path(val).resolve().is_relative_to(allowed_root):
            raise ValueError("local file path outside allowed root")


def _validate_postgres_kwargs(raw_kwargs):
    if raw_kwargs is None:
        return {}
    if not isinstance(raw_kwargs, dict):
        raise ValueError("postgres kwargs must be an object")
    for k in raw_kwargs:
        if not isinstance(k, str) or k not in ALLOWED_POSTGRES_URL_PARAMS:
            raise ValueError(f"unsupported postgres connection parameter: {k}")
    return dict(raw_kwargs)


def _normalize_postgres_connection(conn):
    existing_kwargs = _validate_postgres_kwargs(conn.get("kwargs")) if "kwargs" in conn else None
    if "connection_url" not in conn and "connectionUrl" not in conn and not ("dsn" in conn and not conn.get("host")):
        return conn
    raw_url = conn.get("connection_url") or conn.get("connectionUrl") or conn.get("dsn")
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise ValueError("postgres connection_url must be a non-empty string")
    try:
        parsed = urlsplit(raw_url.strip())
    except ValueError as exc:
        raise ValueError("invalid postgres connection_url") from exc
    if parsed.scheme not in ("postgres", "postgresql"):
        raise ValueError("postgres connection_url must use postgres:// or postgresql:// scheme")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("invalid port in postgres connection_url") from exc
    database = unquote(parsed.path.lstrip("/"))
    if not parsed.hostname or not parsed.username or not database or "/" in database:
        raise ValueError("postgres connection_url must include user, host, and database")
    normalized = {k: v for k, v in conn.items() if k not in ("connection_url", "connectionUrl", "dsn")}
    normalized["host"] = parsed.hostname
    normalized["port"] = str(port or 5432)
    normalized["database"] = database
    normalized["user"] = unquote(parsed.username)
    if parsed.password is not None:
        normalized["password"] = unquote(parsed.password)
    if parsed.query:
        merged_kwargs = existing_kwargs if existing_kwargs is not None else {}
        for k, v in parse_qsl(parsed.query, keep_blank_values=True):
            if k not in ALLOWED_POSTGRES_URL_PARAMS:
                raise ValueError(f"unsupported postgres connection parameter: {k}")
            merged_kwargs.setdefault(k, v)
        normalized["kwargs"] = merged_kwargs
    return normalized


def _harden_duckdb_connector(connector, source, conn):
    from wren.model.data_source import DataSource

    if source not in (DataSource.duckdb, DataSource.local_file, DataSource.datafusion):
        return
    duckdb_conn = getattr(connector, "connection", None)
    if duckdb_conn is None:
        duckdb_conn = getattr(connector, "_connection", None)
    if duckdb_conn is None:
        return
    root_env = os.environ.get("WREN_LOCAL_FILE_ROOT", "").strip()
    fmt = conn.get("format") if isinstance(conn, dict) else getattr(conn, "format", None)
    url = conn.get("url") if isinstance(conn, dict) else getattr(conn, "url", None)
    if root_env:
        allowed_dirs = [str(Path(root_env).resolve())]
    elif fmt in (None, "", "duckdb"):
        allowed_dirs = []
    elif isinstance(url, str) and url.strip():
        allowed_dirs = [str(Path(url.strip()).resolve())]
    else:
        allowed_dirs = []
    dirs_sql = ", ".join("'" + d.replace("'", "''") + "'" for d in allowed_dirs)
    lock = getattr(connector, "_connection_lock", None)

    def _apply():
        duckdb_conn.execute("SET memory_limit = '256MB'")
        duckdb_conn.execute("SET threads = 2")
        duckdb_conn.execute(f"SET allowed_directories = [{dirs_sql}]")
        duckdb_conn.execute("SET enable_external_access = false")

    if lock is not None:
        with lock:
            _apply()
    else:
        _apply()


def _canonical_conn_key(source, conn, timeout_sec):
    from wren.model.data_source import DataSource

    key_data = {"conn": conn, "timeout": timeout_sec}
    if source in (DataSource.duckdb, DataSource.local_file, DataSource.datafusion):
        root_env = os.environ.get("WREN_LOCAL_FILE_ROOT", "").strip()
        key_data["root"] = str(Path(root_env).resolve()) if root_env else ""
        key_data["resolvedPaths"] = {
            k: str(Path(conn[k]).resolve())
            for k in ("url", "source", "path")
            if k in conn and isinstance(conn[k], str) and "\x00" not in conn[k]
        }
    encoded = json.dumps(key_data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _prepare_connection(source, conn, timeout_sec):
    from wren.model.data_source import DataSource, X_WREN_DB_STATEMENT_TIMEOUT
    _check_local_file_paths(source, conn)
    normalized = _normalize_postgres_connection(conn) if source == DataSource.postgres else conn
    return normalized, source.get_connection_info(normalized, headers={X_WREN_DB_STATEMENT_TIMEOUT: str(timeout_sec)})


def _make_engine(manifest_b64, source, conn_info, raw_conn=None):
    from wren.config import WrenConfig
    from wren.engine import WrenEngine
    engine = WrenEngine(manifest_b64, source, conn_info, fallback=False, config=WrenConfig(strict_mode=True))
    if conn_info:
        try:
            connector = engine._get_connector()
            _harden_duckdb_connector(connector, source, conn_info if raw_conn is None else raw_conn)
        except Exception:
            with suppress(Exception):
                engine.close()
            raise
    return engine


@contextmanager
def _lease_engine(cache_key, manifest_b64, source, conn_info, raw_conn=None):
    engine = _ENGINE_CACHE.checkout(cache_key)
    if engine is None:
        engine = _make_engine(manifest_b64, source, conn_info, raw_conn=raw_conn)
    healthy = False
    try:
        yield engine
        healthy = True
    finally:
        _ENGINE_CACHE.checkin(cache_key, engine, healthy=healthy)


def _validate_read_only_sql(sql, model_names, source):
    from sqlglot import exp, parse_one
    from wren.config import WrenConfig
    from wren.mdl.cte_rewriter import get_sqlglot_dialect
    from wren.model.error import ErrorCode, ErrorPhase, WrenError
    from wren.policy import validate_sql_policy
    from wren.read_only import validate_read_only_query

    dialect = get_sqlglot_dialect(source)
    validate_read_only_query(sql, dialect)
    statement = parse_one(sql, dialect=dialect)
    if any(w.args.get("recursive") for w in statement.find_all(exp.With)):
        raise WrenError(
            ErrorCode.INVALID_SQL,
            "Recursive queries are not supported by the read-only analytical query policy.",
            phase=ErrorPhase.SQL_POLICY_CHECK,
        )
    if any(t.db or t.catalog for t in statement.find_all(exp.Table)):
        raise WrenError(
            ErrorCode.MODEL_NOT_FOUND,
            "Query only unqualified bound models.",
            phase=ErrorPhase.SQL_POLICY_CHECK,
        )
    validate_sql_policy(statement, model_names, WrenConfig(strict_mode=True, allowed_source_functions=frozenset()))


def _wren_error_payload(exc, *scrub_values):
    if (code := getattr(exc, "error_code", None)) is not None:
        phase = getattr(exc, "phase", None)
        return {
            "ok": False,
            "error": _scrub(getattr(exc, "message", None) or str(exc), *scrub_values)[:2000],
            "code": getattr(code, "name", str(code)),
            "phase": getattr(phase, "name", None),
        }
    return None


def _write_file(root, rel, content):
    if not isinstance(rel, str) or not isinstance(content, str):
        raise ValueError("projectFiles must map relative paths to text")
    path = PurePosixPath(rel) if rel and "\x00" not in rel and "\\" not in rel else None
    if path is None or path.is_absolute() or any(p in ("..", ".", "") for p in path.parts):
        raise ValueError(f"invalid project path: {rel!r}")
    if path.name in (".env", "profiles.yml"):
        raise ValueError(f"credential files are not accepted: {rel!r}")
    dest = root.joinpath(*path.parts).resolve()
    if not dest.is_relative_to(root):
        raise ValueError(f"invalid project path: {rel!r}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(content, encoding="utf-8")


def _extract_build_error(scrubbed, returncode):
    lines = [line.strip() for line in scrubbed.splitlines() if line.strip()]
    err_lines = [line for line in lines if line.startswith("[ERROR]")]
    if not err_lines:
        err_lines = [line for line in lines if line != "Build aborted due to validation errors."]
    msg = "; ".join(err_lines) if err_lines else f"build exited with code {returncode}"
    return msg[:2000]


def _write_and_build(project_files, datasource, connection, prefix, truncate_err=False):
    try:
        source = _parse_datasource(datasource)
    except ValueError as exc:
        return _log_err(_scrub(str(exc), connection))
    with tempfile.TemporaryDirectory(prefix=prefix) as tmp:
        root = Path(tmp).resolve()
        try:
            for rel, content in project_files.items():
                _write_file(root, rel, content)
        except (ValueError, OSError) as exc:
            msg = _scrub(str(exc), connection)
            return _log_err(msg[:2000] if truncate_err else msg)
        cmd = [w] if (w := shutil.which("wren")) else [sys.executable, "-m", "wren.cli"]
        try:
            proc = subprocess.run(
                [*cmd, "context", "build", "--path", str(root)],
                capture_output=True, text=True, timeout=BUILD_TIMEOUT_SECONDS, cwd=str(Path(__file__).resolve().parent),
            )
        except subprocess.TimeoutExpired:
            return _log_err(f"build timed out after {BUILD_TIMEOUT_SECONDS}s")
        scrubbed = _scrub(proc.stdout + proc.stderr, connection)
        trunc, log = len(scrubbed) > LOG_TAIL_CHARS, scrubbed[-LOG_TAIL_CHARS:]
        if proc.returncode != 0:
            return _log_err(_extract_build_error(scrubbed, proc.returncode), log, trunc)
        manifest_path = root / "target" / "mdl.json"
        if not manifest_path.is_file():
            return _log_err("build produced no target/mdl.json", log, trunc)
        manifest = manifest_path.read_text(encoding="utf-8")
        try:
            manifest_data = json.loads(manifest)
        except json.JSONDecodeError:
            return _log_err("generated mdl.json is not valid JSON", log, trunc)
        if not isinstance(manifest_data, dict):
            return _log_err("generated mdl.json must be a JSON object", log, trunc)
        if (manifest_data.get("dataSource") or "").lower() != source.value.lower():
            return _log_err("built MDL dataSource does not match requested datasource", log, trunc)
        manifest_b64 = base64.b64encode(manifest.encode("utf-8")).decode("ascii")
        try:
            from wren.mdl import get_session_context

            _validate_manifest_ref_sql(manifest_data, source)
            rlac_props = _collect_rlac_properties(manifest_data)
            with _make_engine(manifest_b64, source, {}) as engine:
                for view in manifest_data.get("views") or []:
                    if not isinstance(view, dict):
                        continue
                    name = view.get("name", "<unknown>")
                    stmt = (view.get("statement") or "").strip()
                    if not stmt:
                        return _log_err(f"View '{name}': empty statement", log, trunc)
                    engine.dry_plan(stmt, properties=rlac_props or None)
            get_session_context(manifest_b64, None, None, source.name)
        except Exception as exc:
            return _log_err(_scrub(f"MDL validation failed: {exc}", connection)[:2000], log, trunc)
        return {"ok": True, "mdlManifest": manifest, "log": log, "logTruncated": trunc}


def _with_connector(payload, err_fn, fail_msg, fn):
    ds_raw, connection = payload.get("datasource"), payload.get("connection")
    if not isinstance(ds_raw, str) or not isinstance(connection, dict):
        return err_fn("datasource must be a string and connection must be an object")
    connector = None
    try:
        from pydantic import ValidationError
        from wren.connector.factory import get_connector
        try:
            source = _parse_datasource(ds_raw)
            timeout_sec = _parse_timeout(payload.get("timeoutSeconds"))
            _, conn_info = _prepare_connection(source, connection, timeout_sec)
        except ValidationError as exc:
            return err_fn(_validation_error_text(exc, connection))
        except ValueError as exc:
            return err_fn(_scrub(str(exc), connection)[:2000])
        connector = get_connector(source, conn_info)
        _harden_duckdb_connector(connector, source, connection)
        return fn(connector, source, connection)
    except Exception as exc:
        _log_exception(exc, connection)
        return err_fn(f"{type(exc).__name__}: {fail_msg}")
    finally:
        if connector is not None:
            with suppress(Exception):
                connector.close()


def _test_connection(payload):
    return _with_connector(
        payload, lambda e: {"ok": False, "error": e}, "database connection failed",
        lambda c, _src, _conn: (c.query("SELECT 1"), {"ok": True})[1],
    )


def _build(payload):
    datasource = payload.get("datasource")
    connection = {} if payload.get("connection") is None else payload.get("connection")
    files = payload.get("projectFiles")
    if not isinstance(datasource, str) or not isinstance(connection, dict):
        return _log_err("datasource must be a string and connection must be an object")
    if not isinstance(files, dict) or not files:
        return _log_err("projectFiles must be a non-empty object")
    return _write_and_build(files, datasource, connection, "wren-build-")


def _table_rows_dicts(table):
    cols = list(table.schema.names)
    col_lists = [col.to_pylist() for col in table.columns]
    return [{cols[c]: col_lists[c][r] for c in range(len(cols))} for r in range(table.num_rows)]


def _sanitize_model_name(raw):
    cleaned = re.sub(r"[/\\\x00\s]+", "_", raw).replace("..", "_").strip(".")
    if not cleaned or cleaned in (".", ".."):
        raise ValueError(f"unsupported table name for model generation: {raw!r}")
    return cleaned


def _assign_model_names(tables):
    counts = {}
    for row in tables:
        table = row["table_name"]
        if not isinstance(table, str) or not table or table in (".", "..") or any(s in table for s in ("..", "/", "\\", "\x00")):
            raise ValueError(f"unsupported table name for model generation: {table!r}")
        counts[table] = counts.get(table, 0) + 1
    used = set()
    assigned = {}
    for is_dup_pass in (False, True):
        for row in tables:
            catalog, schema_name, table = row["table_catalog"] or "", row["table_schema"] or "", row["table_name"]
            is_dup = counts[table] > 1
            if is_dup != is_dup_pass:
                continue
            if not is_dup:
                base = table
            elif schema_name:
                base = _sanitize_model_name(f"{schema_name}_{table}")
            elif catalog:
                base = _sanitize_model_name(f"{catalog}_{table}")
            else:
                base = _sanitize_model_name(table)
            candidate = base
            if candidate in used and catalog and schema_name:
                candidate = _sanitize_model_name(f"{catalog}_{schema_name}_{table}")
            suffix = 2
            while candidate in used:
                candidate = f"{base}_{suffix}"
                suffix += 1
            used.add(candidate)
            assigned[(catalog, schema_name, table)] = candidate
    return assigned


def _introspect_constraints(connector, source):
    from wren.model.data_source import DataSource
    pks, fks = {}, []
    if source in (DataSource.duckdb, DataSource.local_file):
        with suppress(Exception):
            rows = _table_rows_dicts(connector.query(
                "SELECT database_name, schema_name, table_name, constraint_type, "
                "constraint_column_names, referenced_table, referenced_column_names "
                "FROM duckdb_constraints() "
                "WHERE constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY') "
                "AND LOWER(schema_name) NOT IN ('information_schema', 'pg_catalog', 'mysql', 'performance_schema', 'sys', 'system') "
                "AND LOWER(database_name) NOT IN ('system', 'temp')"
            ))
            for r in rows:
                cat, sch, tbl = r.get("database_name") or "", r.get("schema_name") or "", r.get("table_name")
                if not tbl:
                    continue
                if r.get("constraint_type") == "PRIMARY KEY":
                    cols = [c for c in (r.get("constraint_column_names") or []) if isinstance(c, str) and c]
                    if cols:
                        pks[(cat, sch, tbl)] = cols
                elif r.get("constraint_type") == "FOREIGN KEY":
                    ref_tbl = r.get("referenced_table")
                    fk_cols = [c for c in (r.get("constraint_column_names") or []) if isinstance(c, str) and c]
                    pk_cols = [c for c in (r.get("referenced_column_names") or []) if isinstance(c, str) and c]
                    if ref_tbl and fk_cols and len(fk_cols) == len(pk_cols):
                        fks.append(((cat, sch, tbl), fk_cols, (cat, sch, ref_tbl), pk_cols))
        return pks, fks

    if source == DataSource.postgres:
        with suppress(Exception):
            pk_rows = _table_rows_dicts(connector.query(
                "SELECT current_database() AS table_catalog, ns.nspname AS table_schema, cls.relname AS table_name, "
                "att.attname AS column_name "
                "FROM pg_catalog.pg_constraint con "
                "JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid "
                "JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace "
                "CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord) "
                "JOIN pg_catalog.pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = u.attnum "
                "WHERE con.contype = 'p' AND ns.nspname NOT IN ('information_schema', 'pg_catalog') "
                "ORDER BY ns.nspname, cls.relname, con.conname, u.ord"
            ))
            for r in pk_rows:
                key = (r.get("table_catalog") or "", r.get("table_schema") or "", r.get("table_name"))
                if key[2] and r.get("column_name"):
                    pks.setdefault(key, []).append(r["column_name"])
            fk_rows = _table_rows_dicts(connector.query(
                "SELECT current_database() AS table_catalog, ns.nspname AS table_schema, cls.relname AS table_name, "
                "con.conname AS constraint_name, att.attname AS column_name, "
                "ref_ns.nspname AS referenced_schema, ref_cls.relname AS referenced_table, ref_att.attname AS referenced_column "
                "FROM pg_catalog.pg_constraint con "
                "JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid "
                "JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace "
                "JOIN pg_catalog.pg_class ref_cls ON ref_cls.oid = con.confrelid "
                "JOIN pg_catalog.pg_namespace ref_ns ON ref_ns.oid = ref_cls.relnamespace "
                "CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS u(attnum, ref_attnum, ord) "
                "JOIN pg_catalog.pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = u.attnum "
                "JOIN pg_catalog.pg_attribute ref_att ON ref_att.attrelid = con.confrelid AND ref_att.attnum = u.ref_attnum "
                "WHERE con.contype = 'f' AND ns.nspname NOT IN ('information_schema', 'pg_catalog') "
                "ORDER BY ns.nspname, cls.relname, con.conname, u.ord"
            ))
            grouped = {}
            for r in fk_rows:
                cat = r.get("table_catalog") or ""
                src = (cat, r.get("table_schema") or "", r.get("table_name"))
                dst = (cat, r.get("referenced_schema") or "", r.get("referenced_table"))
                cname = r.get("constraint_name") or ""
                if src[2] and dst[2] and r.get("column_name") and r.get("referenced_column"):
                    entry = grouped.setdefault((src, cname, dst), ([], []))
                    entry[0].append(r["column_name"])
                    entry[1].append(r["referenced_column"])
            for (src, _cname, dst), (fk_cols, pk_cols) in grouped.items():
                if fk_cols and len(fk_cols) == len(pk_cols):
                    fks.append((src, fk_cols, dst, pk_cols))
            return pks, fks

    with suppress(Exception):
        pk_rows = _table_rows_dicts(connector.query(
            "SELECT tc.table_catalog, tc.table_schema, tc.table_name, kcu.column_name "
            "FROM information_schema.table_constraints tc "
            "JOIN information_schema.key_column_usage kcu "
            "ON tc.constraint_catalog = kcu.constraint_catalog "
            "AND tc.constraint_schema = kcu.constraint_schema "
            "AND tc.constraint_name = kcu.constraint_name "
            "AND tc.table_name = kcu.table_name "
            "WHERE tc.constraint_type = 'PRIMARY KEY' "
            "AND LOWER(tc.table_schema) NOT IN ('information_schema', 'pg_catalog', 'mysql', 'performance_schema', 'sys', 'system') "
            "ORDER BY tc.table_catalog, tc.table_schema, tc.table_name, kcu.ordinal_position"
        ))
        for r in pk_rows:
            key = (r.get("table_catalog") or "", r.get("table_schema") or "", r.get("table_name"))
            if key[2] and r.get("column_name"):
                pks.setdefault(key, []).append(r["column_name"])
    with suppress(Exception):
        fk_rows = _table_rows_dicts(connector.query(
            "SELECT fk_kcu.table_catalog, fk_kcu.table_schema, fk_kcu.table_name, fk_kcu.constraint_name, fk_kcu.column_name, "
            "pk_kcu.table_catalog AS referenced_catalog, pk_kcu.table_schema AS referenced_schema, "
            "pk_kcu.table_name AS referenced_table, pk_kcu.column_name AS referenced_column "
            "FROM information_schema.referential_constraints rc "
            "JOIN information_schema.key_column_usage fk_kcu "
            "ON rc.constraint_catalog = fk_kcu.constraint_catalog "
            "AND rc.constraint_schema = fk_kcu.constraint_schema "
            "AND rc.constraint_name = fk_kcu.constraint_name "
            "JOIN information_schema.key_column_usage pk_kcu "
            "ON rc.unique_constraint_catalog = pk_kcu.constraint_catalog "
            "AND rc.unique_constraint_schema = pk_kcu.constraint_schema "
            "AND rc.unique_constraint_name = pk_kcu.constraint_name "
            "AND fk_kcu.ordinal_position = pk_kcu.ordinal_position "
            "WHERE LOWER(fk_kcu.table_schema) NOT IN ('information_schema', 'pg_catalog', 'mysql', 'performance_schema', 'sys', 'system') "
            "ORDER BY fk_kcu.table_catalog, fk_kcu.table_schema, fk_kcu.table_name, fk_kcu.constraint_name, fk_kcu.ordinal_position"
        ))
        grouped = {}
        for r in fk_rows:
            src = (r.get("table_catalog") or "", r.get("table_schema") or "", r.get("table_name"))
            dst = (r.get("referenced_catalog") or "", r.get("referenced_schema") or "", r.get("referenced_table"))
            cname = r.get("constraint_name") or ""
            if src[2] and dst[2] and r.get("column_name") and r.get("referenced_column"):
                entry = grouped.setdefault((src, cname, dst), ([], []))
                entry[0].append(r["column_name"])
                entry[1].append(r["referenced_column"])
        for (src, _cname, dst), (fk_cols, pk_cols) in grouped.items():
            if fk_cols and len(fk_cols) == len(pk_cols):
                fks.append((src, fk_cols, dst, pk_cols))
    return pks, fks


def _quote_ident(ident):
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", ident):
        return ident
    return '"' + ident.replace('"', '""') + '"'


def _generate_mdl(payload):
    from wren.mdl.cte_rewriter import get_sqlglot_dialect
    from wren.model.data_source import DataSource
    from wren.type_mapping import parse_type

    def run(connector, source, connection):
        excluded_schemas = ", ".join(f"'{s}'" for s in sorted(SYSTEM_SCHEMAS))
        cat_filter = ""
        if source in (DataSource.duckdb, DataSource.local_file):
            excluded_cats = ", ".join(f"'{c}'" for c in sorted(DUCKDB_SYSTEM_CATALOGS))
            cat_filter = f" AND LOWER(table_catalog) NOT IN ({excluded_cats})"

        tables = _table_rows_dicts(connector.query(
            "SELECT table_catalog, table_schema, table_name, table_type "
            "FROM information_schema.tables "
            f"WHERE UPPER(table_type) IN ('BASE TABLE', 'VIEW') AND LOWER(table_schema) NOT IN ({excluded_schemas}){cat_filter} "
            "ORDER BY table_catalog, table_schema, table_name"
        ))
        if len(tables) > MAX_REFLECT_TABLES:
            return _log_err(f"schema reflection found {len(tables)} tables, exceeding the limit of {MAX_REFLECT_TABLES}")

        cols_by_tbl = {}
        for col in _table_rows_dicts(connector.query(
            "SELECT table_catalog, table_schema, table_name, column_name, data_type, is_nullable "
            "FROM information_schema.columns "
            f"WHERE LOWER(table_schema) NOT IN ({excluded_schemas}){cat_filter} "
            "ORDER BY table_catalog, table_schema, table_name, ordinal_position"
        )):
            key = (col["table_catalog"] or "", col["table_schema"] or "", col["table_name"])
            cols_by_tbl.setdefault(key, []).append(col)

        pks, fks = _introspect_constraints(connector, source)
        dialect = get_sqlglot_dialect(source)

        project_files = {
            "wren_project.yml": f'schema_version: 5\nname: generated\nversion: "1.0"\ncatalog: wren\nschema: public\ndata_source: {source.value}\n',
            "knowledge/knowledge.yml": "schema_version: 1\n",
        }
        try:
            model_by_key = _assign_model_names(tables)
            cols_by_model = {}
            for row in tables:
                catalog, schema_name, table = row["table_catalog"] or "", row["table_schema"] or "", row["table_name"]
                tbl_key = (catalog, schema_name, table)
                model_name = model_by_key[tbl_key]
                raw_cols = cols_by_tbl.get(tbl_key, [])
                col_names = [c["column_name"] for c in raw_cols]
                col_name_set = set(col_names)
                cols_by_model[model_name] = col_name_set

                pk_cols = [c for c in pks.get(tbl_key, []) if c in col_name_set]
                pk_set = set(pk_cols)
                primary_key = pk_cols[0] if len(pk_cols) == 1 else (pk_cols if len(pk_cols) > 1 else None)

                model_cols = []
                for c in raw_cols:
                    raw_type = str(c["data_type"] or "")
                    norm_type = parse_type(raw_type, dialect) if raw_type else ""
                    col_doc = {
                        "name": c["column_name"],
                        "type": norm_type,
                        "is_calculated": False,
                        "not_null": str(c["is_nullable"] or "").upper() == "NO",
                    }
                    if c["column_name"] in pk_set:
                        col_doc["is_primary_key"] = True
                    col_doc["properties"] = {}
                    model_cols.append(col_doc)

                model_doc = {
                    "name": model_name,
                    "table_reference": {"catalog": catalog, "schema": schema_name, "table": table},
                    "columns": model_cols,
                    "primary_key": primary_key,
                    "cached": False,
                    "properties": {},
                }
                project_files[f"models/{model_name}/metadata.yml"] = yaml.safe_dump(
                    model_doc, default_flow_style=False, sort_keys=False, allow_unicode=True
                )

            relationships = []
            used_rel_names = set()
            for src_key, fk_cols, dst_key, pk_cols in fks:
                src_model = model_by_key.get(src_key)
                dst_model = model_by_key.get(dst_key)
                if not src_model or not dst_model:
                    continue
                if not all(c in cols_by_model.get(src_model, ()) for c in fk_cols):
                    continue
                if not all(c in cols_by_model.get(dst_model, ()) for c in pk_cols):
                    continue
                base_rel = f"{src_model}_{dst_model}"
                rel_name = base_rel
                if rel_name in used_rel_names:
                    rel_name = f"{base_rel}_{fk_cols[0]}"
                suffix = 2
                while rel_name in used_rel_names:
                    rel_name = f"{base_rel}_{suffix}"
                    suffix += 1
                used_rel_names.add(rel_name)
                cond = " AND ".join(
                    f"{_quote_ident(src_model)}.{_quote_ident(fc)} = {_quote_ident(dst_model)}.{_quote_ident(pc)}"
                    for fc, pc in zip(fk_cols, pk_cols)
                )
                relationships.append({
                    "name": rel_name,
                    "models": [src_model, dst_model],
                    "join_type": "MANY_TO_ONE",
                    "condition": cond,
                })
            project_files["relationships.yml"] = (
                yaml.safe_dump({"relationships": relationships}, default_flow_style=False, sort_keys=False, allow_unicode=True)
                if relationships
                else "relationships: []\n"
            )
        except (KeyError, TypeError, ValueError) as exc:
            return _log_err(_scrub(f"schema reflection failed: {exc}", connection)[:2000])

        res = _write_and_build(project_files, source.value, connection, "wren-generate-", truncate_err=True)
        return {**res, "projectFiles": project_files} if res["ok"] else res

    return _with_connector(payload, _log_err, "schema reflection failed", run)


def _bytes_to_json(value):
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError:
        return base64.b64encode(value).decode("ascii")


def _json_value(value):
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return None if not math.isfinite(value) else value
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, (datetime.date, datetime.datetime, datetime.time)):
        return value.isoformat()
    if isinstance(value, bytes):
        return _bytes_to_json(value)
    try:
        json.dumps(value, allow_nan=False)
        return value
    except (TypeError, ValueError):
        return str(value)


def _is_json_primitive_arrow_type(arrow_type):
    types = pa.types
    is_string_view = getattr(types, "is_string_view", None)
    if (
        types.is_null(arrow_type)
        or types.is_boolean(arrow_type)
        or types.is_integer(arrow_type)
        or types.is_string(arrow_type)
        or types.is_large_string(arrow_type)
        or (is_string_view is not None and is_string_view(arrow_type))
    ):
        return True
    if types.is_dictionary(arrow_type):
        return _is_json_primitive_arrow_type(arrow_type.value_type)
    if types.is_list(arrow_type) or types.is_large_list(arrow_type) or types.is_fixed_size_list(arrow_type):
        return _is_json_primitive_arrow_type(arrow_type.value_type)
    if types.is_struct(arrow_type):
        return all(_is_json_primitive_arrow_type(field.type) for field in arrow_type)
    if types.is_map(arrow_type):
        return _is_json_primitive_arrow_type(arrow_type.key_type) and _is_json_primitive_arrow_type(arrow_type.item_type)
    return False


def _convert_column_values(values, arrow_type):
    if arrow_type is None or pa is None:
        return [_json_value(v) for v in values]
    types = pa.types
    if types.is_dictionary(arrow_type):
        return _convert_column_values(values, arrow_type.value_type)
    if _is_json_primitive_arrow_type(arrow_type):
        return values
    if types.is_floating(arrow_type):
        isfinite = math.isfinite
        return [v if v is None or isfinite(v) else None for v in values]
    if types.is_decimal(arrow_type):
        return [None if v is None else str(v) for v in values]
    if types.is_date(arrow_type) or types.is_time(arrow_type) or types.is_timestamp(arrow_type):
        return [None if v is None else v.isoformat() for v in values]
    is_binary_view = getattr(types, "is_binary_view", None)
    if (
        types.is_binary(arrow_type)
        or types.is_large_binary(arrow_type)
        or types.is_fixed_size_binary(arrow_type)
        or (is_binary_view is not None and is_binary_view(arrow_type))
    ):
        return [None if v is None else _bytes_to_json(v) for v in values]
    return [_json_value(v) for v in values]


def _extract_table_result(table, max_rows):
    cols = list(table.schema.names)
    if len(cols) > MAX_COLUMNS:
        return {"ok": False, "error": "结果列过多"}
    trunc = table.num_rows > max_rows
    if trunc:
        table = table.slice(0, max_rows)
    col_lists = [_convert_column_values(col.to_pylist(), getattr(col, "type", None)) for col in table.columns]
    rows = [list(row) for row in zip(*col_lists)] if cols else [[] for _ in range(table.num_rows)]
    return {"ok": True, "columns": cols, "rows": rows, "rowCount": len(rows), "truncated": trunc}


def _execute_sql_query(mdl_str, source, conn, sql, props, max_rows, timeout_sec, mdl_entry=None):
    from pydantic import ValidationError
    try:
        mdl_hash, manifest_b64, _ = mdl_entry or _get_mdl_entry(mdl_str, source)
        normalized, conn_info = _prepare_connection(source, conn, timeout_sec)
        cache_key = (mdl_hash, source.value, _canonical_conn_key(source, normalized, timeout_sec))
        with _lease_engine(cache_key, manifest_b64, source, conn_info, raw_conn=conn) as engine:
            table = engine.query(sql, limit=max_rows + 1, properties=props, read_only=True)
        return _extract_table_result(table, max_rows)
    except ValidationError as exc:
        return {"ok": False, "error": _validation_error_text(exc, conn)}
    except ValueError as exc:
        return {"ok": False, "error": _scrub(str(exc), conn)[:2000]}
    except Exception as exc:
        if err := _wren_error_payload(exc, conn):
            return err
        _log_exception(exc, conn)
        return {"ok": False, "error": "query failed"}


def _query(payload):
    mdl, ds_raw, conn, sql, props_raw, max_rows_raw, timeout_raw = (
        payload.get(k) for k in ("mdlManifest", "datasource", "connection", "sql", "properties", "maxRows", "timeoutSeconds")
    )
    if not isinstance(conn, dict):
        return {"ok": False, "error": "connection must be an object"}
    if not isinstance(sql, str) or not sql:
        return {"ok": False, "error": "sql must be a non-empty string"}
    try:
        source = _parse_datasource(ds_raw)
        props = _parse_properties(props_raw)
        max_rows_val = _parse_nonneg_int(max_rows_raw, "maxRows")
        timeout_sec = _parse_timeout(timeout_raw)
    except ValueError as exc:
        return {"ok": False, "error": _scrub(str(exc), conn)[:2000]}
    max_rows = min(DEFAULT_MAX_ROWS if max_rows_val is None else max_rows_val, MAX_ROWS)
    return _execute_sql_query(mdl, source, conn, sql, props, max_rows, timeout_sec)


def _dry_plan(payload):
    mdl, ds_raw, sql, props_raw = (payload.get(k) for k in ("mdlManifest", "datasource", "sql", "properties"))
    if not isinstance(sql, str) or not sql:
        return {"ok": False, "error": "sql must be a non-empty string"}
    try:
        source = _parse_datasource(ds_raw)
        props = _parse_properties(props_raw)
        mdl_hash, manifest_b64, model_names = _get_mdl_entry(mdl, source)
        _validate_read_only_sql(sql, model_names, source)
        cache_key = (mdl_hash, source.value, _NO_CONN_KEY)
        with _lease_engine(cache_key, manifest_b64, source, {}) as engine:
            return {"ok": True, "dialectSql": engine.dry_plan(sql, properties=props)}
    except ValueError as exc:
        return {"ok": False, "error": str(exc)[:2000]}
    except Exception as exc:
        if err := _wren_error_payload(exc, {}):
            return err
        _log_exception(exc, {})
        return {"ok": False, "error": "dry-plan failed"}


def _dry_run(payload):
    mdl, ds_raw, conn, sql, props_raw, timeout_raw = (
        payload.get(k) for k in ("mdlManifest", "datasource", "connection", "sql", "properties", "timeoutSeconds")
    )
    if not isinstance(conn, dict):
        return {"ok": False, "error": "connection must be an object"}
    if not isinstance(sql, str) or not sql:
        return {"ok": False, "error": "sql must be a non-empty string"}
    from pydantic import ValidationError
    try:
        source = _parse_datasource(ds_raw)
        props = _parse_properties(props_raw)
        timeout_sec = _parse_timeout(timeout_raw)
        mdl_hash, manifest_b64, model_names = _get_mdl_entry(mdl, source)
        normalized, conn_info = _prepare_connection(source, conn, timeout_sec)
        _validate_read_only_sql(sql, model_names, source)
        cache_key = (mdl_hash, source.value, _canonical_conn_key(source, normalized, timeout_sec))
        with _lease_engine(cache_key, manifest_b64, source, conn_info, raw_conn=conn) as engine:
            engine.dry_run(sql, properties=props)
        return {"ok": True}
    except ValidationError as exc:
        return {"ok": False, "error": _validation_error_text(exc, conn)}
    except ValueError as exc:
        return {"ok": False, "error": _scrub(str(exc), conn)[:2000]}
    except Exception as exc:
        if err := _wren_error_payload(exc, conn):
            return err
        _log_exception(exc, conn)
        return {"ok": False, "error": "dry-run failed"}


def _join_member_list(raw, name, required=False):
    if raw is None:
        if required:
            raise ValueError(f"{name} must be a non-empty list of strings")
        return ""
    if isinstance(raw, str):
        items = [s.strip() for s in raw.split(",") if s.strip()]
    elif isinstance(raw, list) and all(isinstance(s, str) for s in raw):
        items = [s.strip() for s in raw if s.strip()]
    else:
        raise ValueError(f"{name} must be a list of strings")
    if required and not items:
        raise ValueError(f"{name} must contain at least one item")
    return ",".join(items)


def _str_list(raw, name):
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(s, str) for s in raw):
        raise ValueError(f"{name} must be a list of strings")
    return raw


def _query_cube(payload):
    mdl = payload.get("mdlManifest")
    ds_raw = payload.get("datasource")
    conn = payload.get("connection")
    cube = payload.get("cube")
    measures_raw = payload.get("measures")
    dims_raw = payload.get("dimensions")
    time_dim = payload.get("timeDimension")
    filters_raw = payload.get("filters")
    order_raw = payload.get("orderBy")
    limit_raw = payload.get("limit")
    offset_raw = payload.get("offset")
    sql_only = payload.get("sqlOnly", False)
    props_raw = payload.get("properties")
    timeout_raw = payload.get("timeoutSeconds")

    if not isinstance(sql_only, bool):
        return {"ok": False, "error": "sqlOnly must be a boolean"}
    if not sql_only and not isinstance(conn, dict):
        return {"ok": False, "error": "connection must be an object"}
    if sql_only and conn is not None and not isinstance(conn, dict):
        return {"ok": False, "error": "connection must be an object"}
    if not isinstance(cube, str) or not cube.strip():
        return {"ok": False, "error": "cube must be a non-empty string"}
    if time_dim is not None and (not isinstance(time_dim, str) or not time_dim.strip()):
        return {"ok": False, "error": "timeDimension must be a non-empty string"}

    conn_for_scrub = conn or {}
    try:
        source = _parse_datasource(ds_raw)
        mdl_entry = _get_mdl_entry(mdl, source)
        measures_str = _join_member_list(measures_raw, "measures", required=True)
        dims_str = _join_member_list(dims_raw, "dimensions", required=False)
        filters = _str_list(filters_raw, "filters")
        order_by = _str_list(order_raw, "orderBy")
        limit_val = _parse_nonneg_int(limit_raw, "limit")
        offset_val = _parse_nonneg_int(offset_raw, "offset")
        props = _parse_properties(props_raw)
        timeout_sec = _parse_timeout(timeout_raw)

        import typer
        from wren.cube_cli import _build_cube_query
        from wren_core import cube_query_to_sql
        try:
            cube_query = _build_cube_query(
                cube.strip(), measures_str, dims_str,
                time_dim.strip() if time_dim else None,
                filters, order_by, limit_val, offset_val,
            )
            cube_sql = cube_query_to_sql(json.dumps(cube_query), mdl)
        except (ValueError, typer.BadParameter) as exc:
            return {"ok": False, "error": _scrub(str(exc), conn_for_scrub)[:2000]}
    except ValueError as exc:
        return {"ok": False, "error": _scrub(str(exc), conn_for_scrub)[:2000]}
    except Exception as exc:
        if err := _wren_error_payload(exc, conn_for_scrub):
            return err
        _log_exception(exc, conn_for_scrub)
        return {"ok": False, "error": "query-cube failed"}

    if sql_only:
        return {"ok": True, "sql": cube_sql}

    max_rows = min(DEFAULT_MAX_ROWS if limit_val is None else limit_val, MAX_ROWS)
    res = _execute_sql_query(mdl, source, conn, cube_sql, props, max_rows, timeout_sec, mdl_entry=mdl_entry)
    return {"ok": True, "sql": cube_sql, **{k: v for k, v in res.items() if k != "ok"}} if res["ok"] else res


def _list_functions(payload):
    mdl, ds_raw = payload.get("mdlManifest"), payload.get("datasource")
    try:
        source = _parse_datasource(ds_raw)
        _, manifest_b64, _ = _get_mdl_entry(mdl, source)
        from wren.mdl import get_session_context
        session = get_session_context(manifest_b64, None, None, source.name)
        return {"ok": True, "functions": [f.to_dict() for f in session.get_available_functions()]}
    except ValueError as exc:
        return {"ok": False, "error": str(exc)[:2000]}
    except Exception as exc:
        if err := _wren_error_payload(exc, {}):
            return err
        _log_exception(exc, {})
        return {"ok": False, "error": f"list-functions failed: {exc}"[:2000]}


def _has_module(name):
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _health_payload():
    try:
        wrenai_ver = version("wrenai")
    except Exception:
        wrenai_ver = "unknown"
    try:
        wren_core_ver = version("wren-core-py")
    except Exception:
        wren_core_ver = "unknown"
    datasources = sorted(ds for ds, mod in _DRIVER_CHECKS.items() if _has_module(mod))
    return {"ok": True, "wrenai": wrenai_ver, "wrenCore": wren_core_ver, "datasources": datasources}


ROUTES = {
    "/test-connection": (_test_connection, False),
    "/build": (_build, True),
    "/query": (_query, False),
    "/generate-mdl": (_generate_mdl, True),
    "/dry-plan": (_dry_plan, False),
    "/dry-run": (_dry_run, False),
    "/query-cube": (_query_cube, False),
    "/list-functions": (_list_functions, False),
}


class Handler(BaseHTTPRequestHandler):
    server_version, sys_version = "wren-runtime", ""
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt, *args):
        sys.stderr.write(f"{self.address_string()} {self.command} {self.path.split('?', 1)[0]}\n")

    def _send(self, status, payload, close_connection=False):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        if close_connection:
            self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        if self.headers.get_all("Transfer-Encoding"):
            return None, "Transfer-Encoding not supported", True
        cl_headers = self.headers.get_all("Content-Length") or ()
        if len(cl_headers) != 1:
            return None, "missing or duplicate Content-Length", True
        raw = cl_headers[0].strip()
        if not (raw.isascii() and raw.isdigit()):
            return None, "invalid Content-Length", True
        length = int(raw)
        if length > MAX_BODY_BYTES:
            return None, "request body too large", True
        body = self.rfile.read(length)
        if len(body) != length:
            return None, "incomplete request body", True
        try:
            return json.loads(body), None, False
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None, "invalid JSON", False

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/health":
            return self._send(200, _health_payload())
        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if (entry := ROUTES.get(self.path.split("?", 1)[0])) is None:
            return self._send(404, {"ok": False, "error": "not found"}, close_connection=True)
        route, with_log = entry
        err_body = lambda msg: _log_err(msg) if with_log else {"ok": False, "error": msg}
        payload, error, fatal = self._read_json()
        if error is not None:
            return self._send(400, err_body(error), close_connection=fatal)
        if not isinstance(payload, dict):
            return self._send(400, err_body("body must be a JSON object"))
        try:
            with REQUEST_SEM:
                result = route(payload)
            self._send(200, result)
        except Exception as exc:
            _log_exception(exc, payload)
            self._send(500, err_body("internal error"))


class RuntimeServer(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64


if __name__ == "__main__":
    server = RuntimeServer((os.environ.get("WREN_RUNTIME_HOST", "0.0.0.0"), int(os.environ.get("PORT", "8080"))), Handler)
    server.serve_forever()
