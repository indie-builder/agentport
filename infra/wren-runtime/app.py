# Trusted single-machine/container-internal service: no request authentication, credentials travel over plaintext internal HTTP, never expose publicly.
import base64, datetime, decimal, json, math, os, re, shutil, subprocess, sys, tempfile
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit

MAX_BODY_BYTES, LOG_TAIL_CHARS, BUILD_TIMEOUT_SECONDS = 20 * 1024 * 1024, 8000, 180
DEFAULT_MAX_ROWS, MAX_ROWS, MAX_COLUMNS, MAX_REFLECT_TABLES = 500, 10_000, 200, 200
SECRET_HINTS = ("password", "secret", "token", "credential", "connection_url", "connectionurl", "dsn", "access_key", "private_key")

logger = None
with suppress(Exception):
    from loguru import logger
    logger.remove()
    logger.add(sys.stderr, level="WARNING")

def _log_err(error, log="", truncated=False):
    return {"ok": False, "log": log, "logTruncated": truncated, "error": error}

def _collect_secrets(value, key=""):
    if isinstance(value, dict):
        return [s for k, v in value.items() for s in _collect_secrets(v, k)]
    if isinstance(value, list):
        return [s for v in value for s in _collect_secrets(v, key)]
    kl = key.lower()
    if isinstance(value, str) and any(h in kl for h in SECRET_HINTS):
        secrets = [value]
        if kl in ("connection_url", "connectionurl", "dsn"):
            with suppress(ValueError):
                if pwd := urlsplit(value).password:
                    secrets.extend([pwd, *([dec] if (dec := unquote(pwd)) != pwd else [])])
        return secrets
    return []

def _scrub(text, value):
    hex_ci = lambda b: "".join(d if d.isdigit() else f"[{d.lower()}{d}]" for d in f"{b:02X}")
    for secret in sorted({s for s in _collect_secrets(value) if s}, key=len, reverse=True):
        bases = {secret, json.dumps(secret)[1:-1], json.dumps(secret, ensure_ascii=False)[1:-1], repr(secret)[1:-1]}
        for variant in sorted({v for b in bases for v in (b, b.replace("/", "\\/")) if v}, key=len, reverse=True):
            text = text.replace(variant, "******")
        pat = "".join(f"(?:{''.join(f'%{hex_ci(b)}' for b in ch.encode('utf-8'))}|{re.escape(ch)})" for ch in secret)
        text = re.sub(pat, "******", text)
    return text

def _validation_error_text(exc, connection):
    try:
        errors = exc.errors(include_input=False, include_url=False)
    except TypeError:
        errors = exc.errors()
    parts = [f"{'.'.join(str(p) for p in e.get('loc', ())) or '<root>'}: {e.get('type', 'invalid')}" for e in errors]
    return _scrub("; ".join(parts), connection)[:2000] or "connection validation failed"

def _log_exception(exc, value):
    if logger is not None:
        with suppress(Exception):
            logger.warning(_scrub(f"{type(exc).__name__}: {exc}", value)[:4000])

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

def _write_and_build(project_files, datasource, connection, prefix, truncate_err=False):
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
            lines = [line.strip() for line in log.splitlines() if line.strip()]
            return _log_err(lines[-1][:2000] if lines else f"build exited with code {proc.returncode}", log, trunc)
        manifest_path = root / "target" / "mdl.json"
        if not manifest_path.is_file():
            return _log_err("build produced no target/mdl.json", log, trunc)
        manifest = manifest_path.read_text(encoding="utf-8")
        try:
            manifest_data = json.loads(manifest)
        except json.JSONDecodeError:
            return _log_err("generated mdl.json is not valid JSON", log, trunc)
        if manifest_data.get("dataSource") != datasource:
            return _log_err("built MDL dataSource does not match requested datasource", log, trunc)
        return {"ok": True, "mdlManifest": manifest, "log": log, "logTruncated": trunc}

def _with_connector(payload, err_fn, fail_msg, fn):
    datasource, connection = payload.get("datasource"), payload.get("connection")
    if not isinstance(datasource, str) or not isinstance(connection, dict):
        return err_fn("datasource must be a string and connection must be an object")
    connector = None
    try:
        from pydantic import ValidationError
        from wren.connector.factory import get_connector
        from wren.model.data_source import DataSource
        try:
            source = DataSource(datasource)
            connector = get_connector(source, source.get_connection_info(connection))
        except ValidationError as exc:
            return err_fn(_validation_error_text(exc, connection))
        return fn(connector, datasource, connection)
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
        lambda c, _ds, _conn: (c.query("SELECT 1"), {"ok": True})[1],
    )

def _build(payload):
    datasource, connection, files = payload.get("datasource"), payload.get("connection"), payload.get("projectFiles")
    if not isinstance(datasource, str) or not isinstance(connection, dict):
        return _log_err("datasource must be a string and connection must be an object")
    if not isinstance(files, dict) or not files:
        return _log_err("projectFiles must be a non-empty object")
    return _write_and_build(files, datasource, connection, "wren-build-")

def _generate_mdl(payload):
    def run(connector, datasource, connection):
        tables = connector.query(
            "select table_catalog, table_schema, table_name from information_schema.tables "
            "where table_schema not in ('information_schema', 'pg_catalog') order by table_catalog, table_schema, table_name"
        ).to_pylist()
        if len(tables) > MAX_REFLECT_TABLES:
            return _log_err(f"schema reflection found {len(tables)} tables, exceeding the limit of {MAX_REFLECT_TABLES}")
        cols_by_tbl = {}
        for col in connector.query(
            "select table_catalog, table_schema, table_name, column_name, data_type, is_nullable "
            "from information_schema.columns where table_schema not in ('information_schema', 'pg_catalog') "
            "order by table_catalog, table_schema, table_name, ordinal_position"
        ).to_pylist():
            cols_by_tbl.setdefault((col["table_catalog"], col["table_schema"], col["table_name"]), []).append(col)
        project_files = {
            "wren_project.yml": f'schema_version: 5\nname: generated\nversion: "1.0"\ncatalog: wren\nschema: public\ndata_source: {datasource}\n',
            "relationships.yml": "relationships: []\n",
        }
        try:
            for row in tables:
                catalog, schema_name, table = row["table_catalog"], row["table_schema"], row["table_name"]
                if not isinstance(table, str) or not table or table in (".", "..") or any(s in table for s in ("..", "/", "\\", "\x00")):
                    raise ValueError(f"unsupported table name for model generation: {table!r}")
                path = f"models/{table}/metadata.yml"
                if path in project_files:
                    raise ValueError(f"duplicate table name across schemas: {table!r}")
                project_files[path] = json.dumps({
                    "name": table, "table_reference": {"catalog": catalog, "schema": schema_name, "table": table},
                    "columns": [
                        {"name": c["column_name"], "type": str(c["data_type"]).upper(), "is_calculated": False, "not_null": c["is_nullable"] == "NO", "properties": {}}
                        for c in cols_by_tbl.get((catalog, schema_name, table), [])
                    ],
                    "primary_key": None, "cached": False, "properties": {},
                }, ensure_ascii=False)
        except (KeyError, TypeError, ValueError) as exc:
            return _log_err(_scrub(f"schema reflection failed: {exc}", connection)[:2000])
        res = _write_and_build(project_files, datasource, connection, "wren-generate-", truncate_err=True)
        return {**res, "projectFiles": project_files} if res["ok"] else res
    return _with_connector(payload, _log_err, "schema reflection failed", run)

def _json_value(value):
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)): return None
    if isinstance(value, decimal.Decimal): return str(value)
    if isinstance(value, (datetime.date, datetime.datetime, datetime.time)): return value.isoformat()
    if isinstance(value, bytes):
        try: return value.decode("utf-8")
        except UnicodeDecodeError: return base64.b64encode(value).decode("ascii")
    try:
        json.dumps(value, allow_nan=False)
        return value
    except (TypeError, ValueError):
        return str(value)

def _query(payload):
    mdl, ds, conn, sql, props, max_rows = (payload.get(k) for k in ("mdlManifest", "datasource", "connection", "sql", "properties", "maxRows"))
    checks = [
        (not isinstance(mdl, str) or not mdl, "mdlManifest must be a non-empty string"),
        (not isinstance(ds, str) or not ds, "datasource must be a non-empty string"),
        (not isinstance(conn, dict), "connection must be an object"),
        (not isinstance(sql, str) or not sql, "sql must be a non-empty string"),
        (props is not None and (not isinstance(props, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in props.items())), "properties must map strings to strings"),
        (max_rows is not None and (isinstance(max_rows, bool) or not isinstance(max_rows, int) or max_rows < 0), "maxRows must be a non-negative integer"),
    ]
    if err := next((msg for bad, msg in checks if bad), None):
        return {"ok": False, "error": err}
    max_rows, engine = min(DEFAULT_MAX_ROWS if max_rows is None else max_rows, MAX_ROWS), None
    try:
        from wren.config import WrenConfig
        from wren.engine import WrenEngine
        engine = WrenEngine(base64.b64encode(mdl.encode("utf-8")).decode("ascii"), ds, conn, fallback=False, config=WrenConfig(strict_mode=True))
        table = engine.query(sql, limit=max_rows + 1, properties=props, read_only=True)
        cols = list(table.schema.names)
        if len(cols) > MAX_COLUMNS: return {"ok": False, "error": "结果列过多"}
        rows = [[_json_value(r.get(c)) for c in cols] for r in table.to_pylist()]
        trunc = len(rows) > max_rows
        rows = rows[:max_rows] if trunc else rows
        return {"ok": True, "columns": cols, "rows": rows, "rowCount": len(rows), "truncated": trunc}
    except Exception as exc:
        if (code := getattr(exc, "error_code", None)) is not None:
            phase = getattr(exc, "phase", None)
            return {"ok": False, "error": _scrub(getattr(exc, "message", None) or str(exc), conn)[:2000], "code": getattr(code, "name", str(code)), "phase": getattr(phase, "name", None)}
        _log_exception(exc, conn)
        return {"ok": False, "error": "query failed"}
    finally:
        if engine is not None:
            with suppress(Exception):
                engine.close()

ROUTES = {"/test-connection": (_test_connection, False), "/build": (_build, True), "/query": (_query, False), "/generate-mdl": (_generate_mdl, True)}

class Handler(BaseHTTPRequestHandler):
    server_version, sys_version = "wren-runtime", ""
    timeout = 30
    def log_message(self, fmt, *args):
        sys.stderr.write(f"{self.address_string()} {self.command} {self.path.split('?', 1)[0]}\n")

    def _send(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        if (raw := self.headers.get("Content-Length")) is None: return None, "missing Content-Length"
        try: length = int(raw)
        except ValueError: return None, "invalid Content-Length"
        if length < 0 or length > MAX_BODY_BYTES: return None, "request body too large"
        try: return json.loads(self.rfile.read(length)), None
        except (json.JSONDecodeError, UnicodeDecodeError): return None, "invalid JSON"

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/health":
            try: installed = version("wrenai")
            except Exception: installed = "unknown"
            return self._send(200, {"ok": True, "wrenai": installed})
        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if (entry := ROUTES.get(self.path.split("?", 1)[0])) is None:
            return self._send(404, {"ok": False, "error": "not found"})
        route, with_log = entry
        err_body = lambda msg: _log_err(msg) if with_log else {"ok": False, "error": msg}
        payload, error = self._read_json()
        if error is not None: return self._send(400, err_body(error))
        if not isinstance(payload, dict): return self._send(400, err_body("body must be a JSON object"))
        try: self._send(200, route(payload))
        except Exception as exc:
            _log_exception(exc, payload)
            self._send(200, err_body("internal error"))

if __name__ == "__main__":
    server = ThreadingHTTPServer((os.environ.get("WREN_RUNTIME_HOST", "0.0.0.0"), int(os.environ.get("PORT", "8080"))), Handler)
    server.daemon_threads = True
    server.serve_forever()
