from __future__ import annotations

import ctypes
import json
import mimetypes
import os
import re
import sys
import threading
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

MIME_OVERRIDES = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".ico": "image/x-icon",
    ".wasm": "application/wasm",
    ".vrm": "application/octet-stream",
}


def resolve_paths() -> tuple[Path, Path, Path]:
    if getattr(sys, "frozen", False):
        app_dir = Path(sys.executable).resolve().parent
        meipass = Path(getattr(sys, "_MEIPASS", app_dir))
        return app_dir, meipass / "web", meipass / "favicon.ico"
    app_dir = Path(__file__).resolve().parent.parent
    return app_dir, app_dir / "build" / "web", app_dir / "build" / "favicon.ico"


def safe_stem(raw: str, fallback: str = "snapshot") -> str:
    cleaned = re.sub(r"[^\w\-]+", "_", unquote(raw)).strip("_.-")[:64]
    return cleaned or fallback


def safe_vrm_name(raw: str) -> str | None:
    name = Path(unquote(raw).replace("\\", "/")).name.strip()
    if not name or name in {".", ".."} or not name.lower().endswith(".vrm"):
        return None
    if any(ch in name for ch in '<>:"/\\|?*') or any(ord(ch) < 32 for ch in name):
        return None
    return name


def list_models(models_dir: Path) -> list[dict]:
    items: list[dict] = []
    if not models_dir.exists():
        return items
    for p in sorted(models_dir.iterdir(), key=lambda x: x.name.lower()):
        if not p.is_file() or p.suffix.lower() != ".vrm":
            continue
        st = p.stat()
        items.append(
            {
                "id": f"disk:{p.name}",
                "name": p.stem,
                "size": st.st_size,
                "addedAt": int(st.st_mtime * 1000),
            }
        )
    return items


_CONFIG_LOCK = threading.Lock()


def read_config_file(config_path: Path) -> dict:
    with _CONFIG_LOCK:
        if not config_path.is_file():
            return {}
        try:
            data = json.loads(config_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}


def write_config_file(config_path: Path, data: dict) -> None:
    with _CONFIG_LOCK:
        tmp = config_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(config_path)


def make_handler(dist_dir: Path, models_dir: Path, config_path: Path, snapshots_dir: Path):
    dist_root = dist_dir.resolve()
    models_root = models_dir.resolve()
    snapshots_root = snapshots_dir.resolve()

    class LiteHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"

        def log_message(self, format: str, *args) -> None:
            return

        def _send_json(self, obj: object, status: int = HTTPStatus.OK) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_file(self, path: Path, no_store: bool = False) -> None:
            if not path.is_file():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            mime = MIME_OVERRIDES.get(path.suffix.lower())
            if not mime:
                mime, _ = mimetypes.guess_type(str(path))
                mime = mime or "application/octet-stream"
            size = path.stat().st_size
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(size))
            if no_store:
                self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with path.open("rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/config":
                self._send_json(read_config_file(config_path))
                return

            if path == "/api/models":
                self._send_json(list_models(models_root))
                return

            if path.startswith("/models/"):
                fname = safe_vrm_name(path[len("/models/") :])
                if not fname:
                    self.send_error(HTTPStatus.BAD_REQUEST)
                    return
                target = (models_root / fname).resolve()
                if target.parent != models_root or not target.is_file():
                    self.send_error(HTTPStatus.NOT_FOUND)
                    return
                self._send_file(target, no_store=True)
                return

            rel = unquote(path.lstrip("/")) or "index.html"
            target = (dist_root / rel).resolve()
            try:
                target.relative_to(dist_root)
            except ValueError:
                self.send_error(HTTPStatus.FORBIDDEN)
                return
            if target.is_dir():
                target = target / "index.html"
            if not target.is_file():
                target = dist_root / "index.html"
            self._send_file(target)

        def _save_body_to_file(self, target: Path, length: int) -> None:
            remaining = length
            with target.open("wb") as f:
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    f.write(chunk)
                    remaining -= len(chunk)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/api/config":
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    raw = self.rfile.read(max(0, length)).decode("utf-8")
                    data = json.loads(raw) if raw else {}
                    if not isinstance(data, dict):
                        raise ValueError("config must be a JSON object")
                    write_config_file(config_path, data)
                    self._send_json({"ok": True})
                except Exception as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.BAD_REQUEST)
                return

            if path == "/api/models/upload":
                raw_name = (qs.get("name") or [""])[0]
                fname = safe_vrm_name(raw_name)
                if not fname:
                    self._send_json({"error": "invalid filename"}, HTTPStatus.BAD_REQUEST)
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    length = 0
                if length <= 0:
                    self._send_json({"error": "empty body"}, HTTPStatus.BAD_REQUEST)
                    return
                models_root.mkdir(parents=True, exist_ok=True)
                target = (models_root / fname).resolve()
                if target.parent != models_root:
                    self._send_json({"error": "invalid path"}, HTTPStatus.BAD_REQUEST)
                    return
                self._save_body_to_file(target, length)
                st = target.stat()
                self._send_json(
                    {
                        "id": f"disk:{target.name}",
                        "name": target.stem,
                        "size": st.st_size,
                        "addedAt": int(st.st_mtime * 1000),
                    }
                )
                return

            if path == "/api/snapshot":
                raw_name = (qs.get("name") or ["snapshot"])[0]
                stem = safe_stem(raw_name, "snapshot")
                stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
                fname = f"{stem}_{stamp}.png"
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    length = 0
                if length <= 0:
                    self._send_json({"error": "empty body"}, HTTPStatus.BAD_REQUEST)
                    return
                snapshots_root.mkdir(parents=True, exist_ok=True)
                target = (snapshots_root / fname).resolve()
                if target.parent != snapshots_root:
                    self._send_json({"error": "invalid path"}, HTTPStatus.BAD_REQUEST)
                    return
                self._save_body_to_file(target, length)
                self._send_json({"ok": True, "filename": fname, "path": str(target)})
                return

            if path == "/api/models/delete":
                raw_name = (qs.get("name") or [""])[0]
                fname = safe_vrm_name(raw_name)
                if not fname:
                    self._send_json({"error": "invalid filename"}, HTTPStatus.BAD_REQUEST)
                    return
                target = (models_root / fname).resolve()
                if target.parent == models_root and target.is_file():
                    target.unlink()
                self._send_json({"ok": True})
                return

            self.send_error(HTTPStatus.NOT_FOUND)

    return LiteHandler


class FastThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server(
    dist_dir: Path, models_dir: Path, config_path: Path, snapshots_dir: Path
) -> tuple[FastThreadingHTTPServer, int]:
    handler = make_handler(dist_dir, models_dir, config_path, snapshots_dir)
    server = FastThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True
    )
    thread.start()
    return server, port


def set_hwnd_topmost(hwnd: int, on: bool) -> bool:
    if not hwnd:
        return False
    HWND_TOPMOST = -1
    HWND_NOTOPMOST = -2
    SWP_NOSIZE = 0x0001
    SWP_NOMOVE = 0x0002
    SWP_NOACTIVATE = 0x0010
    SWP_ASYNCWINDOWPOS = 0x4000
    user32 = ctypes.windll.user32
    user32.SetWindowPos.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_uint,
    ]
    user32.SetWindowPos.restype = ctypes.c_bool
    insert_after = HWND_TOPMOST if on else HWND_NOTOPMOST
    return bool(
        user32.SetWindowPos(
            ctypes.c_void_p(hwnd),
            ctypes.c_void_p(insert_after),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
        )
    )


def open_in_shell(path: Path, select_file: bool = False) -> None:
    def _run() -> None:
        if select_file and path.is_file():
            try:
                ole32 = ctypes.windll.ole32
                shell32 = ctypes.windll.shell32
                shell32.ILCreateFromPathW.argtypes = [ctypes.c_wchar_p]
                shell32.ILCreateFromPathW.restype = ctypes.c_void_p
                shell32.SHOpenFolderAndSelectItems.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_uint,
                    ctypes.c_void_p,
                    ctypes.c_ulong,
                ]
                shell32.SHOpenFolderAndSelectItems.restype = ctypes.c_long
                shell32.ILFree.argtypes = [ctypes.c_void_p]
                ole32.CoInitialize(None)
                try:
                    pidl = shell32.ILCreateFromPathW(str(path))
                    if pidl:
                        try:
                            if shell32.SHOpenFolderAndSelectItems(pidl, 0, None, 0) == 0:
                                return
                        finally:
                            shell32.ILFree(pidl)
                finally:
                    ole32.CoUninitialize()
            except Exception:
                pass
        target = path.parent if select_file else path
        target.mkdir(parents=True, exist_ok=True)
        os.startfile(str(target))

    threading.Thread(target=_run, daemon=True).start()


class DesktopApi:
    def __init__(self, app_dir: Path, models_dir: Path, snapshots_dir: Path, config_path: Path) -> None:
        self._app_dir = app_dir
        self._models_dir = models_dir
        self._snapshots_dir = snapshots_dir
        self._config_path = config_path
        self._window = None
        self._hwnd = 0

    def bind(self, window) -> None:
        self._window = window

    def _resolve_hwnd(self) -> int:
        if self._hwnd and ctypes.windll.user32.IsWindow(ctypes.c_void_p(self._hwnd)):
            return self._hwnd
        user32 = ctypes.windll.user32
        pid = os.getpid()
        found = 0

        @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        def enum_cb(hwnd, _lparam):
            nonlocal found
            if not user32.IsWindowVisible(hwnd):
                return True
            win_pid = ctypes.c_ulong(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(win_pid))
            if win_pid.value == pid:
                length = user32.GetWindowTextLengthW(hwnd)
                if length > 0:
                    found = int(hwnd)
                    return False
            return True

        user32.EnumWindows(enum_cb, 0)
        self._hwnd = found
        return found

    def set_topmost(self, on: bool) -> bool:
        val = bool(on)
        hwnd = self._resolve_hwnd()
        if hwnd:
            set_hwnd_topmost(hwnd, val)
        return val

    def open_models_dir(self) -> None:
        self._models_dir.mkdir(parents=True, exist_ok=True)
        open_in_shell(self._models_dir)

    def open_snapshots_dir(self) -> None:
        self._snapshots_dir.mkdir(parents=True, exist_ok=True)
        open_in_shell(self._snapshots_dir)

    def open_config_dir(self) -> None:
        if self._config_path.is_file():
            open_in_shell(self._config_path, select_file=True)
        else:
            open_in_shell(self._app_dir)


def main() -> None:
    app_dir, dist_dir, ico_path = resolve_paths()
    models_dir = app_dir / "models"
    snapshots_dir = app_dir / "snapshots"
    config_path = app_dir / "config.json"
    webview_dir = app_dir / "webview"
    models_dir.mkdir(parents=True, exist_ok=True)
    webview_dir.mkdir(parents=True, exist_ok=True)

    # Embedded WebView2 runtime flags: keep rendering when covered for OBS Window Capture
    # and allow mic/camera access without blocked permission prompts.
    os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
        "--disable-backgrounding-occluded-windows "
        "--disable-renderer-backgrounding "
        "--disable-background-timer-throttling "
        "--use-fake-ui-for-media-stream"
    )

    import webview

    server, port = start_server(dist_dir, models_dir, config_path, snapshots_dir)
    api = DesktopApi(app_dir, models_dir, snapshots_dir, config_path)

    window = webview.create_window(
        "Lite Player",
        url=f"http://127.0.0.1:{port}/",
        js_api=api,
        width=588,
        height=660,
        min_size=(588, 660),
        background_color="#20222b",
    )
    api.bind(window)

    try:
        webview.start(
            gui="edgechromium",
            private_mode=False,
            storage_path=str(webview_dir),
            icon=str(ico_path) if ico_path.is_file() else None,
        )
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
