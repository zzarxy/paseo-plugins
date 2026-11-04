#!/usr/bin/env python3
"""Read-only stats for the Paseo "Resources" plugin, for a WSL distro that another Windows
account owns. Serves GET /probe on 127.0.0.1 only, behind a bearer token. It runs a fixed
read-only shell script (processes, memory, disk, load) and takes no input from the request.
Generated from server/wsl.ts: edit paseo-resources-agent.template.py, then run `tsx gen.mts`."""
import hmac
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROBE = r"""echo $$; echo '@@paseo-resources@@'
uname -r; echo '@@paseo-resources@@'
cat /proc/meminfo; echo '@@paseo-resources@@'
cat /proc/loadavg; echo '@@paseo-resources@@'
cat /proc/uptime; echo '@@paseo-resources@@'
nproc; echo '@@paseo-resources@@'
df -kP / 2>/dev/null; echo '@@paseo-resources@@'
ps -axo pid=,ppid=,pcpu=,rss=,user=,comm=; echo '@@paseo-resources@@'
ps -axo pid=,args=; echo '@@paseo-resources@@'
top -b -n 2 -d 0.5 -w 512 2>/dev/null; echo '@@paseo-resources@@'"""
PORT = int(os.environ.get("PASEO_RESOURCES_PORT", "47831"))
TOKEN_FILE = os.environ.get(
    "PASEO_RESOURCES_TOKEN_FILE", os.path.expanduser("~/.config/paseo-resources/token")
)
TOKEN = open(TOKEN_FILE).read().strip().encode()
if len(TOKEN) < 16:
    raise SystemExit("token too short: " + TOKEN_FILE)


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body=b"", kind="text/plain"):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/probe":
            return self.reply(404)
        sent = self.headers.get("Authorization", "").encode()
        if not hmac.compare_digest(sent, b"Bearer " + TOKEN):
            return self.reply(401)
        try:
            out = subprocess.run(
                ["sh", "-c", PROBE],
                capture_output=True,
                text=True,
                timeout=10,
                env={**os.environ, "LC_ALL": "C"},
            ).stdout
        except subprocess.TimeoutExpired:
            return self.reply(504)
        body = json.dumps({"distro": os.environ.get("WSL_DISTRO_NAME", ""), "probe": out}).encode()
        self.reply(200, body, "application/json")

    def log_message(self, *args):
        pass


ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
