"""Backend API tests for offline-pwa-kit (real server, temp SQLite DB)."""

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.pop("OPENAI_API_KEY", None)  # AI must be OFF for these tests

import server as kit_server  # noqa: E402


def http(method, url, payload=None, raw=None):
    data = raw
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.store = kit_server.Store(os.path.join(cls.tmp.name, "test.db"))
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0),
                                        kit_server.make_handler(cls.store))
        cls.port = cls.httpd.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.tmp.cleanup()

    def sync(self, records):
        status, body = http("POST", self.base + "/sync", {"records": records})
        return status, json.loads(body)

    # -- health ------------------------------------------------------------
    def test_healthz(self):
        status, body = http("GET", self.base + "/healthz")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["status"], "ok")

    # -- sync + changes ------------------------------------------------------
    def test_sync_new_record_then_changes_returns_it(self):
        status, result = self.sync([
            {"id": "n1", "data": {"title": "First", "body": "hello"},
             "updated_at": 1000},
        ])
        self.assertEqual(status, 200)
        self.assertEqual(result["accepted"], ["n1"])
        status, body = http("GET", self.base + "/changes?since=0")
        changes = json.loads(body)
        ids = [r["id"] for r in changes["records"]]
        self.assertIn("n1", ids)
        rec = [r for r in changes["records"] if r["id"] == "n1"][0]
        self.assertEqual(rec["data"]["title"], "First")
        self.assertGreater(changes["cursor"], 0)

    def test_changes_since_cursor_only_returns_newer(self):
        _, first = self.sync([
            {"id": "c1", "data": {"v": 1}, "updated_at": 1000}])
        cursor = first["cursor"]
        self.sync([{"id": "c2", "data": {"v": 2}, "updated_at": 1000}])
        status, body = http("GET", f"{self.base}/changes?since={cursor}")
        changes = json.loads(body)
        ids = [r["id"] for r in changes["records"]]
        self.assertEqual(ids, ["c2"])

    def test_batch_sync(self):
        status, result = self.sync([
            {"id": "b1", "data": {"v": 1}, "updated_at": 1000},
            {"id": "b2", "data": {"v": 2}, "updated_at": 1000},
            {"id": "b3", "data": {"v": 3}, "updated_at": 1000},
        ])
        self.assertEqual(status, 200)
        self.assertEqual(sorted(result["accepted"]), ["b1", "b2", "b3"])

    # -- last-write-wins + conflict log --------------------------------------
    def test_newer_edit_wins_and_logs_conflict(self):
        self.sync([{"id": "lw1", "data": {"v": "old"}, "updated_at": 1000}])
        status, result = self.sync(
            [{"id": "lw1", "data": {"v": "new"}, "updated_at": 2000}])
        self.assertEqual(result["accepted"], ["lw1"])
        self.assertEqual(len(result["conflicts"]), 1)
        _, body = http("GET", self.base + "/changes?since=0")
        rec = [r for r in json.loads(body)["records"] if r["id"] == "lw1"][0]
        self.assertEqual(rec["data"]["v"], "new")
        _, body = http("GET", self.base + "/conflicts")
        entries = [c for c in json.loads(body)["conflicts"]
                   if c["record_id"] == "lw1"]
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["kept"]["v"], "new")
        self.assertEqual(entries[0]["discarded"]["v"], "old")

    def test_older_edit_is_stale_and_logged_not_lost_silently(self):
        self.sync([{"id": "lw2", "data": {"v": "current"}, "updated_at": 5000}])
        status, result = self.sync(
            [{"id": "lw2", "data": {"v": "stale-edit"}, "updated_at": 4000}])
        self.assertEqual(result["stale"], ["lw2"])
        self.assertEqual(len(result["conflicts"]), 1)
        _, body = http("GET", self.base + "/changes?since=0")
        rec = [r for r in json.loads(body)["records"] if r["id"] == "lw2"][0]
        self.assertEqual(rec["data"]["v"], "current")  # server version kept
        _, body = http("GET", self.base + "/conflicts")
        entries = [c for c in json.loads(body)["conflicts"]
                   if c["record_id"] == "lw2"]
        self.assertEqual(entries[0]["discarded"]["v"], "stale-edit")

    def test_equal_timestamp_different_data_conflicts(self):
        self.sync([{"id": "eq1", "data": {"v": "a"}, "updated_at": 3000}])
        _, result = self.sync(
            [{"id": "eq1", "data": {"v": "b"}, "updated_at": 3000}])
        self.assertEqual(result["stale"], ["eq1"])
        self.assertEqual(len(result["conflicts"]), 1)

    def test_idempotent_resend_no_conflict(self):
        rec = {"id": "idem1", "data": {"v": "x"}, "updated_at": 3000}
        self.sync([rec])
        _, result = self.sync([rec])
        self.assertEqual(result["accepted"], ["idem1"])
        self.assertEqual(result["conflicts"], [])

    def test_delete_propagates(self):
        self.sync([{"id": "d1", "data": {"v": 1}, "updated_at": 1000}])
        self.sync([{"id": "d1", "data": {"v": 1}, "updated_at": 2000,
                    "deleted": True}])
        _, body = http("GET", self.base + "/changes?since=0")
        rec = [r for r in json.loads(body)["records"] if r["id"] == "d1"][0]
        self.assertTrue(rec["deleted"])

    # -- validation -----------------------------------------------------------
    def test_invalid_json_rejected(self):
        status, _ = http("POST", self.base + "/sync", raw=b"not json")
        self.assertEqual(status, 400)

    def test_record_missing_id_rejected(self):
        status, _ = self.sync([{"data": {}, "updated_at": 1}])
        self.assertEqual(status, 400)

    def test_changes_bad_since_rejected(self):
        status, _ = http("GET", self.base + "/changes?since=abc")
        self.assertEqual(status, 400)

    # -- static + PWA shell ----------------------------------------------------
    def test_index_served(self):
        status, body = http("GET", self.base + "/")
        self.assertEqual(status, 200)
        self.assertIn("EXAMPLE APP", body)

    def test_service_worker_served(self):
        status, body = http("GET", self.base + "/sw.js")
        self.assertEqual(status, 200)
        self.assertIn("APP_SHELL", body)

    def test_manifest_served(self):
        status, body = http("GET", self.base + "/manifest.webmanifest")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["display"], "standalone")

    def test_path_traversal_blocked(self):
        status, _ = http("GET", self.base + "/../server.py")
        self.assertEqual(status, 404)

    # -- optional AI example ---------------------------------------------------
    def test_ai_summarize_honest_501_without_key(self):
        status, body = http("POST", self.base + "/api/ai/summarize",
                            {"text": "a long note about many things"})
        self.assertEqual(status, 501)
        self.assertIn("not configured", json.loads(body)["error"])

    # -- redaction ---------------------------------------------------------------
    def test_redact_masks_secrets(self):
        fake = "sk-" + "A" * 24
        out = kit_server.redact(f"key={fake} Bearer abc.def-123 token=xyz")
        self.assertNotIn(fake, out)
        self.assertNotIn("abc.def-123", out)


if __name__ == "__main__":
    unittest.main()
