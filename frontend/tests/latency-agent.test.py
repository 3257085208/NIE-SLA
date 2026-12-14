#!/usr/bin/env python3
import http.server
import importlib.util
import json
import os
import queue
import socket
import threading
import time
import urllib.error


os.environ.setdefault("NSTATUS_LATENCY_API_BASE", "https://api.example.test")
os.environ.setdefault("NSTATUS_LATENCY_TOKEN", "test-token")
os.environ.setdefault("NSTATUS_LATENCY_NODE_ID", "test-node")
os.environ.setdefault("NSTATUS_LATENCY_INSTALL_BASE", "https://status.example.test")
os.environ.setdefault("NO_PROXY", "127.0.0.1,localhost")
os.environ.setdefault("no_proxy", "127.0.0.1,localhost")

spec = importlib.util.spec_from_file_location("latency_agent", os.path.join(os.path.dirname(__file__), "..", "latency-agent.py"))
latency_agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(latency_agent)

original_getaddrinfo = latency_agent.socket.getaddrinfo
original_socket = latency_agent.socket.socket

SLOW_PUBLIC = "93.184.216.34"
FAST_PUBLIC = "1.1.1.1"
TIMEOUT_PUBLIC = "8.8.8.8"


class FakeSocket:
    def __init__(self, *_):
        self.timeout = None

    def settimeout(self, timeout):
        self.timeout = timeout

    def connect(self, sockaddr):
        if sockaddr[0] == SLOW_PUBLIC:
            time.sleep(0.35)
            raise TimeoutError("slow address")
        if sockaddr[0] == TIMEOUT_PUBLIC:
            time.sleep(1.2)
            raise TimeoutError("timed out")
        time.sleep(0.02)

    def close(self):
        pass


def fake_getaddrinfo(host, port, type=socket.SOCK_STREAM):
    del type
    if host == "race.example":
        return [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", (SLOW_PUBLIC, port)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", (FAST_PUBLIC, port)),
        ]
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (TIMEOUT_PUBLIC, port))]


try:
    latency_agent.socket.getaddrinfo = fake_getaddrinfo
    latency_agent.socket.socket = FakeSocket

    started = time.monotonic()
    raced = latency_agent.probe({"id": "race", "target_host": "race.example", "target_port": 443, "timeout_ms": 1000})
    elapsed = time.monotonic() - started
    assert raced["ok"] is True, raced
    assert raced["latency_ms"] < 200, raced
    assert elapsed < 0.25, elapsed

    started = time.monotonic()
    timed_out = latency_agent.probe({"id": "timeout", "target_host": "timeout.example", "target_port": 443, "timeout_ms": 1000})
    elapsed = time.monotonic() - started
    assert timed_out["ok"] is False, timed_out
    assert timed_out["latency_ms"] is None, timed_out
    assert elapsed < 1.1, elapsed
finally:
    latency_agent.socket.getaddrinfo = original_getaddrinfo
    latency_agent.socket.socket = original_socket


# API base must stay HTTPS in production; the explicit local test switch only
# permits loopback HTTP and never downgrades a remote/LAN host.
assert latency_agent.validate_api_base("https://api.example.test/", False) == "https://api.example.test"
assert latency_agent.validate_api_base("https://api.example.test/prefix/", False) == "https://api.example.test/prefix"
for invalid in (
    "",
    "http://api.example.test",
    "http://127.0.0.1:8787",
    "http://[::1]:8787",
    "ftp://api.example.test",
    "https://user:pass@api.example.test",
    "https://api.example.test/path?x=1",
    "not a url",
):
    try:
        latency_agent.validate_api_base(invalid, False)
    except ValueError:
        pass
    else:
        raise AssertionError("API base should be rejected: " + invalid)
assert latency_agent.validate_api_base("http://127.0.0.1:8787/", True) == "http://127.0.0.1:8787"
assert latency_agent.validate_api_base("http://localhost:8787", True) == "http://localhost:8787"
assert latency_agent.validate_api_base("http://[::1]:8787", True) == "http://[::1]:8787"
for invalid_local_only in ("http://api.example.test", "http://192.168.1.20:8787", "https://[::1"):
    try:
        latency_agent.validate_api_base(invalid_local_only, True)
    except ValueError:
        pass
    else:
        raise AssertionError("opt-in is loopback-only: " + invalid_local_only)


# Only global unicast addresses survive resolution, including IPv4-mapped IPv6.
assert latency_agent.is_public_unicast_ip(FAST_PUBLIC)
assert latency_agent.is_public_unicast_ip("2606:4700:4700::1111")
assert latency_agent.is_public_unicast_ip("::ffff:8.8.8.8")
for private in (
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "203.0.113.10",
    "::1",
    "::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "not-an-ip",
):
    assert not latency_agent.is_public_unicast_ip(private), private


def mixed_getaddrinfo(host, port, type=socket.SOCK_STREAM):
    del host, type
    return [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.2", port)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.64.0.1", port)),
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::ffff:127.0.0.1", port, 0, 0)),
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("fe80::1", port, 0, 0)),
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::ffff:8.8.8.8", port, 0, 0)),
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700:4700::1111", port, 0, 0)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", (FAST_PUBLIC, port)),
    ]


def private_only_getaddrinfo(host, port, type=socket.SOCK_STREAM):
    del host, type
    return [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", port)),
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::ffff:169.254.169.254", port, 0, 0)),
    ]


try:
    latency_agent.socket.getaddrinfo = mixed_getaddrinfo
    resolved = queue.Queue()
    latency_agent.resolve_target("mixed.example", 443, resolved)
    addresses, error = resolved.get(timeout=1)
    assert error is None, error
    kept = {address[3][0] for address in addresses}
    assert kept == {"::ffff:8.8.8.8", "2606:4700:4700::1111", FAST_PUBLIC}, kept

    latency_agent.socket.getaddrinfo = private_only_getaddrinfo
    blocked = latency_agent.probe({"id": "private", "target_host": "private.example", "target_port": 443, "timeout_ms": 500})
    assert blocked["ok"] is False and blocked["latency_ms"] is None, blocked
    assert "no public TCP address resolved" in blocked["error"], blocked
finally:
    latency_agent.socket.getaddrinfo = original_getaddrinfo


# Normal API calls still send Bearer auth and parse JSON. Redirects are refused
# so the bearer token can never be replayed to a redirect target.
target_requests = []
redirect_hits = []


class TargetHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        target_requests.append({"path": self.path, "authorization": self.headers.get("Authorization")})
        body = json.dumps({"ok": True, "accepted": 2}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class RedirectHandler(http.server.BaseHTTPRequestHandler):
    target_url = ""

    def do_GET(self):
        redirect_hits.append({"path": self.path, "authorization": self.headers.get("Authorization")})
        self.send_response(302)
        self.send_header("Location", self.target_url + "/redirect-target")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        self.do_GET()

    def log_message(self, *_):
        pass


target_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
redirect_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
target_url = "http://127.0.0.1:%d" % target_server.server_address[1]
redirect_url = "http://127.0.0.1:%d" % redirect_server.server_address[1]
RedirectHandler.target_url = target_url
threads = [
    threading.Thread(target=target_server.serve_forever, daemon=True),
    threading.Thread(target=redirect_server.serve_forever, daemon=True),
]
for thread in threads:
    thread.start()
original_api_base = latency_agent.API_BASE
try:
    latency_agent.API_BASE = target_url
    result = latency_agent.api("/api/latency-agent/targets?node_id=test-node")
    assert result == {"ok": True, "accepted": 2}, result
    assert target_requests == [{
        "path": "/api/latency-agent/targets?node_id=test-node",
        "authorization": "Bearer test-token",
    }], target_requests

    latency_agent.API_BASE = redirect_url
    try:
        latency_agent.api("/api/latency-agent/results", {"node_id": "test-node"})
    except urllib.error.HTTPError as error:
        assert error.code == 302, error.code
    else:
        raise AssertionError("redirect must not be followed")
    assert len(redirect_hits) == 1, redirect_hits
    assert len(target_requests) == 1, "Bearer credentials reached the redirect target"
finally:
    latency_agent.API_BASE = original_api_base
    target_server.shutdown()
    redirect_server.shutdown()
    target_server.server_close()
    redirect_server.server_close()

print("external Latency agent strict-timeout and security tests passed")
