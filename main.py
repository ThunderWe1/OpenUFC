"""Python child of the OpenUFC desktop application."""
import os
import json
import sys
import threading
from contextlib import nullcontext
from tempfile import TemporaryDirectory
from pathlib import Path

from laser_platform.server import DesktopServer


def main():
    token = os.environ.pop("OPENUFC_TOKEN", "")
    if len(token) < 32 or len(sys.argv) != 1:
        raise SystemExit("Start OpenUFC from the desktop application.")
    mode = os.environ.pop("OPENUFC_MODE", "desktop")
    if mode == "desktop":
        workdir = nullcontext(Path.cwd())
    elif mode in ("demo", "smoke"):
        from laser_platform.offline import isolate
        isolate()
        workdir = TemporaryDirectory(prefix=f"OpenUFC-{mode}-")
    else:
        raise SystemExit("Unknown desktop mode")
    with workdir as root, DesktopServer(Path(root).resolve(), token, demo=mode == "demo") as server:
        def monitor_parent():
            # EOF also occurs when the desktop process crashes.
            os.read(sys.stdin.fileno(), 1)
            if not server.finished.is_set():
                server.finished.set()
                try:
                    server.desk.close(True)
                finally:
                    server.shutdown()

        threading.Thread(target=monitor_parent, daemon=True).start()
        print(json.dumps({"port": server.server_port, "theme": server.desk.theme}), flush=True)
        server.serve_forever(poll_interval=.1)


if __name__ == "__main__":
    main()
