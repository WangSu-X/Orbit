#!/usr/bin/env python3
"""Run Codex on the same machine as a containerized Orbit Host."""

import os
import select
import socketserver
import subprocess
import sys


class CodexConnection(socketserver.BaseRequestHandler):
    def handle(self):
        disconnected = select.POLLHUP | getattr(select, "POLLRDHUP", 0)
        peer = select.poll()
        peer.register(self.request, disconnected)
        with subprocess.Popen(
            [self.server.codex, "app-server", "--listen", "stdio://"],
            stdin=self.request,
            stdout=self.request,
        ) as process:
            while process.poll() is None:
                if not peer.poll(1000) or process.poll() is not None:
                    continue
                # The Host released this connection. Stop even if Codex is busy.
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()


class CodexServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: codex-socket.py /private/path/codex.sock /absolute/path/to/codex")
    path, codex = map(os.path.abspath, sys.argv[1:])
    os.umask(0o077)
    with CodexServer(path, CodexConnection) as server:
        server.codex = codex
        try:
            server.serve_forever()
        finally:
            os.unlink(path)
