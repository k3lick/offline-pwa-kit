#!/usr/bin/env python3
"""offline-pwa-kit sync server.

Python standard library only (http.server + sqlite3) so it runs anywhere
Python 3 does — including Termux with zero installs.

API:
  POST /sync            batch upsert, last-write-wins per record, conflict log
  GET  /changes?since=N records changed after server sequence N (cursor)
  GET  /conflicts       conflict log entries (newest first)
  GET  /healthz         {"status": "ok", ...}
  POST /api/ai/summarize  OPTIONAL example endpoint (see examples/ai-notes);
                          501 unless OPENAI_API_KEY is set in .env

Everything else is static file serving for web/ (and examples/ under
/examples/). Config via .env (see .env.example). Secrets are never printed;
log lines pass through redact().
"""

import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
EXAMPLES_DIR = BASE_DIR / "examples"

MAX_BODY_BYTES = 1_000_000
MAX_BATCH = 500

# --------------------------------------------------------------------------
# .env loading (never overrides real env vars, never prints values)
# --------------------------------------------------------------------------

def load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
            os.environ.setdefault(key, value)


load_dotenv(BASE_DIR / ".env")

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8901"))
DB_PATH = os.environ.get("DB_PATH", str(BASE_DIR / "data.db"))

# --------------------------------------------------------------------------
# Redaction — applied to every log line and error message
# --------------------------------------------------------------------------

_SECRET_PATTERNS = [
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]+", re.I),
    re.compile(r"sk-[A-Za-z0-9_\-]{8,}"),
    re.compile(r"ghp_[A-Za-z0-9]{8,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{8,}"),
    re.compile(r"AKIA[A-Z0-9]{12,}"),
    re.compile(r"(?i)(api[_-]?key|token|secret|password)\s*[:=]\s*\S+"),
]


def redact(text: str) -> str:
    out = str(text)
    for pat in _SECRET_PATTERNS:
        out = pat.sub("[redacted]", out)
    return out


def log(msg: str) -> None:
    print(redact(msg), flush=True)


# --------------------------------------------------------------------------
# Storage (SQLite)
# --------------------------------------------------------------------------

class Store:
    def __init__(self, db_path: str):
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock, self._conn:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS records (
                    id         TEXT PRIMARY KEY,
                    data       TEXT NOT NULL,
                    updated_at REAL NOT NULL,
                    deleted    INTEGER NOT NULL DEFAULT 0,
                    seq        INTEGER NOT NULL,
                    received_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS conflicts (
                    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                    record_id           TEXT NOT NULL,
                    kept_data           TEXT NOT NULL,
                    discarded_data      TEXT NOT NULL,
                    kept_updated_at     REAL NOT NULL,
                    discarded_updated_at REAL NOT NULL,
                    logged_at           REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS meta (
                    key   TEXT PRIMARY KEY,
                    value INTEGER NOT NULL
                );
                INSERT OR IGNORE INTO meta(key, value) VALUES ('seq', 0);
                """
            )

    def _next_seq(self) -> int:
        self._conn.execute("UPDATE meta SET value = value + 1 WHERE key = 'seq'")
        row = self._conn.execute("SELECT value FROM meta WHERE key = 'seq'").fetchone()
        return int(row["value"])

    def cursor(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT value FROM meta WHERE key = 'seq'").fetchone()
            return int(row["value"])

    def count(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS n FROM records").fetchone()
            return int(row["n"])

    def sync_batch(self, records: list) -> dict:
        """Last-write-wins upsert. Returns accepted/stale/conflicts summary."""
        accepted, stale, conflicts = [], [], []
        now = time.time()
        with self._lock, self._conn:
            for rec in records:
                rid = rec["id"]
                data_json = json.dumps(rec.get("data") or {}, separators=(",", ":"))
                upd = float(rec["updated_at"])
                deleted = 1 if rec.get("deleted") else 0
                existing = self._conn.execute(
                    "SELECT data, updated_at, deleted FROM records WHERE id = ?", (rid,)
                ).fetchone()

                if existing is None:
                    seq = self._next_seq()
                    self._conn.execute(
                        "INSERT INTO records(id, data, updated_at, deleted, seq, received_at)"
                        " VALUES (?, ?, ?, ?, ?, ?)",
                        (rid, data_json, upd, deleted, seq, now),
                    )
                    accepted.append(rid)
                    continue

                ex_upd = float(existing["updated_at"])
                same_content = (
                    existing["data"] == data_json and int(existing["deleted"]) == deleted
                )
                if upd > ex_upd:
                    seq = self._next_seq()
                    self._conn.execute(
                        "UPDATE records SET data = ?, updated_at = ?, deleted = ?,"
                        " seq = ?, received_at = ? WHERE id = ?",
                        (data_json, upd, deleted, seq, now, rid),
                    )
                    accepted.append(rid)
                    if not same_content:
                        self._log_conflict(rid, data_json, upd,
                                           existing["data"], ex_upd, now)
                        conflicts.append({"id": rid, "kept_updated_at": upd,
                                          "discarded_updated_at": ex_upd})
                elif upd < ex_upd:
                    stale.append(rid)
                    if not same_content:
                        self._log_conflict(rid, existing["data"], ex_upd,
                                           data_json, upd, now)
                        conflicts.append({"id": rid, "kept_updated_at": ex_upd,
                                          "discarded_updated_at": upd})
                else:  # equal timestamps
                    if same_content:
                        accepted.append(rid)  # idempotent re-send
                    else:
                        stale.append(rid)
                        self._log_conflict(rid, existing["data"], ex_upd,
                                           data_json, upd, now)
                        conflicts.append({"id": rid, "kept_updated_at": ex_upd,
                                          "discarded_updated_at": upd})
        return {"accepted": accepted, "stale": stale, "conflicts": conflicts,
                "cursor": self.cursor(), "server_time": int(now * 1000)}

    def _log_conflict(self, rid, kept_data, kept_upd, disc_data, disc_upd, now):
        self._conn.execute(
            "INSERT INTO conflicts(record_id, kept_data, discarded_data,"
            " kept_updated_at, discarded_updated_at, logged_at)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (rid, kept_data, disc_data, kept_upd, disc_upd, now),
        )

    def changes_since(self, since: int) -> dict:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, data, updated_at, deleted, seq FROM records"
                " WHERE seq > ? ORDER BY seq ASC", (since,)
            ).fetchall()
        records = [
            {"id": r["id"], "data": json.loads(r["data"]),
             "updated_at": r["updated_at"], "deleted": bool(r["deleted"]),
             "seq": r["seq"]}
            for r in rows
        ]
        return {"records": records, "cursor": self.cursor()}

    def conflicts(self, limit: int = 100) -> list:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, record_id, kept_data, discarded_data,"
                " kept_updated_at, discarded_updated_at, logged_at"
                " FROM conflicts ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [
            {"id": r["id"], "record_id": r["record_id"],
             "kept": json.loads(r["kept_data"]),
             "discarded": json.loads(r["discarded_data"]),
             "kept_updated_at": r["kept_updated_at"],
             "discarded_updated_at": r["discarded_updated_at"],
             "logged_at": r["logged_at"]}
            for r in rows
        ]


# --------------------------------------------------------------------------
# Optional AI example endpoint (off unless OPENAI_API_KEY is configured)
# --------------------------------------------------------------------------

def ai_summarize(text: str) -> tuple:
    """Returns (status, payload). Never prints the key."""
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        return 501, {
            "error": "AI is not configured on this server. Set OPENAI_API_KEY "
                     "(and optionally OPENAI_BASE_URL / OPENAI_MODEL) in .env "
                     "to enable the optional ai-notes example."
        }
    base = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")
    body = json.dumps({
        "model": model,
        "messages": [
            {"role": "system", "content": "Summarise the user's note in 1-2 short sentences."},
            {"role": "user", "content": text[:4000]},
        ],
    }).encode()
    req = urllib.request.Request(
        f"{base}/chat/completions", data=body, method="POST",
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {api_key}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode())
        summary = data["choices"][0]["message"]["content"].strip()
        return 200, {"summary": summary, "model": model}
    except Exception as exc:  # provider error — report honestly, redacted
        return 502, {"error": f"AI provider request failed: {redact(str(exc))}"}


# --------------------------------------------------------------------------
# HTTP handler
# --------------------------------------------------------------------------

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".md": "text/markdown; charset=utf-8",
}


def make_handler(store: Store):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # route through redact()
            log(f"{self.address_string()} {fmt % args}")

        # -- helpers -------------------------------------------------------
        def _send_json(self, status: int, payload: dict):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY_BYTES:
                return None, "request body missing or too large"
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8")), None
            except (ValueError, UnicodeDecodeError):
                return None, "body is not valid JSON"

        def _serve_static(self, url_path: str):
            if url_path.startswith("/examples/"):
                root, rel = EXAMPLES_DIR, url_path[len("/examples/"):]
            else:
                root, rel = WEB_DIR, url_path.lstrip("/")
            if rel == "" or rel.endswith("/"):
                rel += "index.html"
            target = (root / rel).resolve()
            if root.resolve() not in target.parents and target != root.resolve():
                self._send_json(404, {"error": "not found"})
                return
            if not target.is_file():
                self._send_json(404, {"error": "not found"})
                return
            body = target.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type",
                             MIME.get(target.suffix.lower(), "application/octet-stream"))
            self.send_header("Content-Length", str(len(body)))
            if target.name == "sw.js":
                # Service worker script must never be served stale.
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Service-Worker-Allowed", "/")
            self.end_headers()
            self.wfile.write(body)

        # -- routes --------------------------------------------------------
        def do_GET(self):
            parsed = urlparse(self.path)
            path = parsed.path
            if path == "/healthz":
                self._send_json(200, {"status": "ok", "records": store.count(),
                                      "cursor": store.cursor()})
            elif path == "/changes":
                qs = parse_qs(parsed.query)
                try:
                    since = int(qs.get("since", ["0"])[0])
                except ValueError:
                    self._send_json(400, {"error": "since must be an integer cursor"})
                    return
                self._send_json(200, store.changes_since(since))
            elif path == "/conflicts":
                self._send_json(200, {"conflicts": store.conflicts()})
            elif path in ("/sync", "/api/ai/summarize"):
                self._send_json(405, {"error": "POST required"})
            else:
                self._serve_static(path)

        def do_POST(self):
            path = urlparse(self.path).path
            if path == "/sync":
                payload, err = self._read_json()
                if err:
                    self._send_json(400, {"error": err})
                    return
                records = payload.get("records") if isinstance(payload, dict) else None
                if not isinstance(records, list):
                    self._send_json(400, {"error": "expected {\"records\": [...]}"})
                    return
                if len(records) > MAX_BATCH:
                    self._send_json(400, {"error": f"batch too large (max {MAX_BATCH})"})
                    return
                for rec in records:
                    if not isinstance(rec, dict) or not isinstance(rec.get("id"), str) \
                            or not isinstance(rec.get("updated_at"), (int, float)):
                        self._send_json(400, {"error": "each record needs string id "
                                                       "and numeric updated_at"})
                        return
                    if rec.get("data") is not None and not isinstance(rec.get("data"), dict):
                        self._send_json(400, {"error": "record data must be an object"})
                        return
                self._send_json(200, store.sync_batch(records))
            elif path == "/api/ai/summarize":
                payload, err = self._read_json()
                if err:
                    self._send_json(400, {"error": err})
                    return
                text = payload.get("text") if isinstance(payload, dict) else None
                if not isinstance(text, str) or not text.strip():
                    self._send_json(400, {"error": "expected {\"text\": \"...\"}"})
                    return
                status, result = ai_summarize(text)
                self._send_json(status, result)
            else:
                self._send_json(404, {"error": "not found"})

    return Handler


def main():
    store = Store(DB_PATH)
    server = ThreadingHTTPServer((HOST, PORT), make_handler(store))
    log(f"offline-pwa-kit server listening on http://{HOST}:{PORT} (db: {DB_PATH})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
