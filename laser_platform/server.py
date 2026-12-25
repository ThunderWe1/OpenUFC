"""Private loopback transport for a single desktop window."""
import json
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .instruments import Workspace


class DesktopServer(ThreadingHTTPServer):
    daemon_threads = False  # Release open waveform files before removing a temporary library.

    def __init__(self, root, token, *, demo=False):
        super().__init__(("127.0.0.1", 0), Handler)
        self.desk = Workspace(root, demo=demo)
        self.token = token
        self.finished = threading.Event()


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, *args):
        pass

    def reply(self, result, status=200):
        data = json.dumps(result, allow_nan=False, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        token = self.headers.get("X-OpenUFC", "")
        return (self.headers.get("Origin") in (None, "null") and token.isascii()
                and secrets.compare_digest(token, self.server.token))

    def do_GET(self):
        if self.path != "/live" or not self.authorized():
            return self.reply({"error": "Access denied"}, 403)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Access-Control-Allow-Origin", "null")
        self.end_headers()
        self.connection.settimeout(5)
        previous = None
        sent = 0
        try:
            while not self.server.finished.is_set():
                snapshot = self.server.desk.snapshot()
                if snapshot["runs"] != previous or time.monotonic() - sent > 10:
                    self.wfile.write(b"data: " + json.dumps(snapshot, allow_nan=False).encode() + b"\n\n")
                    self.wfile.flush()
                    previous, sent = snapshot["runs"], time.monotonic()
                self.server.finished.wait(.16)
        except OSError:
            return

    def do_POST(self):
        if not self.authorized():
            return self.reply({"error": "Access denied"}, 403)
        desk = self.server.desk
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 65536:
                raise ValueError("Invalid message size")
            args = json.loads(self.rfile.read(size))
            if not isinstance(args, dict):
                raise ValueError("Expected a command object")
            action = self.path.removeprefix("/")
            if action in {"export", "close"} and self.headers.get("X-Desktop") != self.server.token:
                return self.reply({"error": "Desktop authorization required"}, 403)
            if action == "close":
                result = desk.close(args.get("confirm") is True)
            elif action in {"list", "trace", "allan", "noise", "metadata", "title", "delete", "export"}:
                result = desk.recordings(action, args)
            else:
                result = desk.command(action, args)
            self.reply(result)
            if action == "close" and not result["pending"]:
                self.server.finished.set()
                self.server.shutdown()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            self.reply({"error": str(exc) or type(exc).__name__}, 400)
