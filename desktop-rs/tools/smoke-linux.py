"""在独立 Xvfb/DBus 会话内验收 Linux 二进制，绝不连接真实服务。"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Service(BaseHTTPRequestHandler):
    available = False
    offline_probes = 0
    saved = []

    def log_message(self, *args):
        pass

    def reply(self, code, body, login=False):
        self.send_response(code)
        self.send_header("Content-Type", "text/html" if login else "application/json")
        if login:
            self.send_header("Set-Cookie", "pb_session=fixture; HttpOnly; Path=/; SameSite=Lax")
        self.end_headers()
        self.wfile.write((body if login else json.dumps(body)).encode())

    def do_GET(self):
        if not self.available:
            if self.path == "/api/auth/state":
                Service.offline_probes += 1
            self.reply(503, {})
        elif self.path == "/api/auth/state":
            self.reply(200, {"authed": self.headers.get("Cookie") == "pb_session=fixture", "demo": None})
        else:
            self.reply(200, "<title>Pinfolio fixture</title>Ready", True)

    def do_POST(self):
        if not self.available or self.headers.get("Cookie") != "pb_session=fixture":
            self.reply(401, {})
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.saved.append((self.path, body))
        self.reply(201, {"id": 42})


def wait_for(condition, seconds=20):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if condition():
            return
        time.sleep(.25)
    raise TimeoutError(condition)


def x(*args):
    return subprocess.check_output(["xdotool", *args], text=True).strip()


def memory(pid, label):
    pending, seen = [pid], set()
    pss = 0
    while pending:
        child = pending.pop()
        if child in seen:
            continue
        seen.add(child)
        root = Path("/proc") / str(child)
        try:
            for task in (root / "task").iterdir():
                pending.extend(map(int, (task / "children").read_text().split()))
            for line in (root / "smaps_rollup").read_text().splitlines():
                if line.startswith("Pss:"):
                    pss += int(line.split()[1])
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            pass
    print(label, "PSS KiB", pss, "processes", len(seen), flush=True)


def stop(app):
    app.terminate()
    app.wait(10)


with tempfile.TemporaryDirectory() as home, ThreadingHTTPServer(("127.0.0.1", 0), Service) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site = "http://127.0.0.1:" + str(server.server_port)
    env = dict(os.environ, HOME=home, PINBOARD_WEB_URL=site, PINBOARD_NO_OPEN_EXTERNAL="1",
               XDG_DATA_HOME=home + "/data", XDG_CONFIG_HOME=home + "/config", XDG_CACHE_HOME=home + "/cache")
    exe = Path(__file__).resolve().parents[1] / "target/release/pinfolio-rs"
    wm = subprocess.Popen(["openbox"], env=env)
    app = subprocess.Popen([exe], env=env)
    try:
        # 在 30 秒后台轮询之前观测到第二次探测，证明 CSP 允许离线页重试脚本。
        wait_for(lambda: Service.offline_probes >= 2, 20)
        assert app.poll() is None
        memory(app.pid, "offline")
        x("key", "ctrl+alt+n")
        time.sleep(3)
        marker = "offline5511"
        x("type", "--delay", "80", marker)
        x("key", "ctrl+Return")
        wait_for(lambda: list(Path(home).rglob("drafts-v1-*.bin")))
        path = next(Path(home).rglob("drafts-v1-*.bin"))
        assert marker.encode() not in path.read_bytes()
        assert path.with_suffix(".key").stat().st_mode & 0o777 == 0o600
        memory(app.pid, "quick")
        stop(app)
        Service.available = True
        app = subprocess.Popen([exe], env=env)
        wait_for(lambda: Service.saved, 75)
        time.sleep(2)
        memory(app.pid, "online")
        x("key", "ctrl+alt+n")
        time.sleep(4)
        assert Service.saved == [("/api/notes", {"content": marker, "pinned": False})], Service.saved
        print("PASS offline save, restart, HTTP-only login, automatic sync, no replay")
    finally:
        if app.poll() is None:
            stop(app)
        wm.terminate()
        wm.wait(10)
        server.shutdown()
