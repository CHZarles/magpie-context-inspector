from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1] / "page"


class Handler(BaseHTTPRequestHandler):
    service_port = int(os.environ.get("MAGPIE_TRACE_PORT", "3478"))

    def proxy(self):
        if not self.path.startswith("/inspector-api/api/"):
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else None
        headers = {"Origin": "null"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = Request(
            f"http://127.0.0.1:{self.service_port}" + self.path.removeprefix("/inspector-api"),
            data=body, headers=headers, method=self.command,
        )
        try:
            with urlopen(request) as response:
                content = response.read()
                self.send_response(response.status)
                self.send_header("Content-Type", response.headers.get("Content-Type", "application/json"))
        except URLError:
            content = b'{"error":"inspector service unavailable"}'
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
        except HTTPError as error:
            content = error.read()
            self.send_response(error.code)
            self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self):
        if self.path.startswith("/inspector-api/api/"):
            self.proxy()
            return
        path = ROOT / self.path.removeprefix("/inspector/").lstrip("/")
        if not path.is_file():
            if self.path == "/inspector-config.json":
                body = json.dumps({"port": self.service_port, "recordRaw": False}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)
            return
        body = path.read_bytes()
        self.send_response(200)
        content_type = {
            ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
            ".json": "application/json", ".svg": "image/svg+xml",
        }.get(path.suffix, "application/octet-stream")
        self.send_header("Content-Type", content_type)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass

    do_POST = proxy
    do_DELETE = proxy


ThreadingHTTPServer(("127.0.0.1", 3479), Handler).serve_forever()
