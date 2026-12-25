"""Short-lived HTTP connections for public H2H reads.
@spec spec://modules/franchises/FEAT-005-franchise-analytics#data
"""
import gzip
import io
import os
import queue
import threading
import time
import urllib.parse
import urllib.request
from http.client import HTTPSConnection

LIMIT = 8 * 1024 * 1024
HOST = "fantasy-h2h.ru"


def bounded_body(response):
    body = response.read(LIMIT + 1)
    if len(body) > LIMIT:
        raise ValueError("H2H response exceeds 8 MB")
    if response.length:
        raise ValueError("Truncated H2H response")
    return body


class PublicReader:
    """Only idle connections are shared. A response always has a single reader."""

    def __init__(self):
        self.idle = queue.LifoQueue(maxsize=4)
        self.lock = threading.Lock()
        self.counters = dict(requests=0, reused=0, wire_bytes=0, body_bytes=0)
        self.direct = not urllib.request.getproxies().get("https") or urllib.request.proxy_bypass(HOST)

    def close(self):
        while True:
            try:
                self.idle.get_nowait()[1].close()
            except queue.Empty:
                return

    def _acquire(self):
        while True:
            try:
                end, connection = self.idle.get_nowait()
            except queue.Empty:
                return HTTPSConnection(HOST, timeout=40), False
            if end > time.monotonic() and connection.sock is not None:
                return connection, True
            connection.close()

    def read(self, request, redirects=0):
        if request.type != "https" or request.host != HOST or request.get_method() != "GET":
            raise ValueError("Unexpected H2H request")
        if not self.direct or os.getenv("FRANCHISE_HTTP_KEEPALIVE") == "0":
            with urllib.request.urlopen(request, timeout=40) as response:
                return bounded_body(response)

        connection, reused = self._acquire()
        keep = False
        try:
            headers = dict(request.header_items())
            headers["Accept-Encoding"] = "gzip"
            connection.request("GET", request.selector, headers=headers)
            with connection.getresponse() as response:
                if response.status in (301, 302, 303, 307, 308):
                    location = response.getheader("Location")
                    if not location or redirects >= 4:
                        raise ValueError("Invalid H2H redirect")
                    target = urllib.parse.urljoin(request.full_url, location)
                    response.close()
                    connection.close()
                    return self.read(urllib.request.Request(target, headers=dict(request.header_items())), redirects + 1)
                if response.status != 200:
                    raise ValueError(f"H2H HTTP {response.status}")
                wire = bounded_body(response)
                encoding = response.getheader("Content-Encoding", "identity").lower()
                if encoding == "gzip":
                    with gzip.GzipFile(fileobj=io.BytesIO(wire)) as stream:
                        body = stream.read(LIMIT + 1)
                        if len(body) > LIMIT:
                            raise ValueError("H2H response exceeds 8 MB")
                elif encoding == "identity":
                    body = wire
                else:
                    raise ValueError("Unsupported H2H encoding")
                with self.lock:
                    self.counters["requests"] += 1
                    self.counters["reused"] += int(reused)
                    self.counters["wire_bytes"] += len(wire)
                    self.counters["body_bytes"] += len(body)
                keep = not response.will_close
                return body
        finally:
            if keep:
                try:
                    self.idle.put_nowait((time.monotonic() + 8, connection))
                except queue.Full:
                    connection.close()
            else:
                connection.close()
