from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app  # noqa: E402


class DesktopServerTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.dist_dir = root / "dist"
        self.models_dir = root / "models"
        self.snapshots_dir = root / "snapshots"
        self.config_path = root / "config.json"
        self.dist_dir.mkdir()
        self.models_dir.mkdir()
        (self.dist_dir / "index.html").write_text("<html><body>ok</body></html>", encoding="utf-8")
        self.server, port = app.start_server(
            self.dist_dir, self.models_dir, self.config_path, self.snapshots_dir
        )
        self.base = f"http://127.0.0.1:{port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._tmp.cleanup()

    def _get_json(self, path: str):
        with urllib.request.urlopen(self.base + path) as r:
            return json.loads(r.read().decode("utf-8"))

    def _post(self, path: str, data: bytes, content_type: str = "application/octet-stream"):
        req = urllib.request.Request(
            self.base + path, data=data, headers={"Content-Type": content_type}, method="POST"
        )
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read().decode("utf-8"))

    def test_config_roundtrip_and_concurrent_writes(self) -> None:
        self.assertEqual(self._get_json("/api/config"), {})
        errors: list[Exception] = []

        def worker(i: int) -> None:
            try:
                res = self._post(
                    "/api/config",
                    json.dumps({"bg": "green", "step": i}).encode("utf-8"),
                    "application/json",
                )
                self.assertEqual(res, {"ok": True})
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(errors, [])
        cfg = self._get_json("/api/config")
        self.assertEqual(cfg["bg"], "green")
        self.assertIsInstance(cfg["step"], int)

    def test_models_crud_and_path_traversal_guard(self) -> None:
        self.assertEqual(self._get_json("/api/models"), [])
        saved = self._post("/api/models/upload?name=sample.vrm", b"glTF1234")
        self.assertEqual(saved["id"], "disk:sample.vrm")
        self.assertEqual(saved["size"], 8)

        models = self._get_json("/api/models")
        self.assertEqual(len(models), 1)
        self.assertEqual(models[0]["name"], "sample")

        with urllib.request.urlopen(self.base + "/models/sample.vrm") as r:
            self.assertEqual(r.read(), b"glTF1234")

        # Non-VRM extension must be rejected
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._post("/api/models/upload?name=evil.exe", b"MZ")
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()

        # Path traversal gets stripped to basename and stays inside models_dir
        traversal = self._post("/api/models/upload?name=../../escape.vrm", b"glTF")
        self.assertEqual(traversal["id"], "disk:escape.vrm")
        self.assertTrue((self.models_dir / "escape.vrm").is_file())

        self.assertEqual(self._post("/api/models/delete?name=sample.vrm", b""), {"ok": True})
        self.assertEqual(self._post("/api/models/delete?name=escape.vrm", b""), {"ok": True})
        self.assertEqual(self._get_json("/api/models"), [])

    def test_snapshot_saves_png_inside_snapshots_dir(self) -> None:
        self.assertEqual(app.safe_stem("..//../../avatar!@#$"), "avatar")
        self.assertEqual(app.safe_stem("..."), "snapshot")
        png = b"\x89PNG\r\n\x1a\nTESTDATA"
        res = self._post("/api/snapshot?name=..%2F..%2Favatar", png, "image/png")
        self.assertTrue(res["ok"])
        saved = Path(res["path"])
        self.assertEqual(saved.parent.resolve(), self.snapshots_dir.resolve())
        self.assertEqual(saved.read_bytes(), png)


if __name__ == "__main__":
    unittest.main()
