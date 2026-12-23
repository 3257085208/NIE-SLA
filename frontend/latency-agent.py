#!/usr/bin/env python3
"""Independent NIE-SLA external Latency probe node."""

import concurrent.futures
import hashlib
import ipaddress
import json
import os
import queue
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


def env_compat(primary, legacy, default=None):
    value = os.environ.get(primary, os.environ.get(legacy, default))
    if value is None:
        raise KeyError(primary)
    return value


def env_flag(primary, legacy, default=False):
    value = os.environ.get(primary, os.environ.get(legacy))
    if value is None:
        return default
    return str(value).strip().lower() in ("1", "true", "yes", "on")


def validate_api_base(value, allow_insecure_http=False):
    """Validate and normalize the control-plane API base.

    Production nodes must use HTTPS. HTTP is accepted only with the explicit
    local test switch and only for loopback hosts, so the switch can never
    downgrade a real deployment or a LAN/remote API endpoint.
    """
    base = str(value or "").strip().rstrip("/")
    if not base:
        raise ValueError("NIE_SLA_LATENCY_API_BASE or NSTATUS_LATENCY_API_BASE is required")
    if any(character.isspace() or ord(character) < 32 for character in base):
        raise ValueError("Latency Agent API base must not contain whitespace or control characters")
    if "?" in base or "#" in base:
        raise ValueError("Latency Agent API base must not contain a query or fragment")
    try:
        parsed = urllib.parse.urlsplit(base)
        _ = parsed.port
        hostname = (parsed.hostname or "").lower()
    except ValueError as error:
        raise ValueError("Latency Agent API base is invalid: " + str(error))
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not hostname:
        raise ValueError("Latency Agent API base must be an http(s) URL with a host")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError("Latency Agent API base must not contain credentials")
    if scheme == "https":
        return base
    local = hostname in ("localhost", "127.0.0.1", "::1") or hostname.endswith(".localhost")
    if allow_insecure_http and local:
        return base
    if allow_insecure_http:
        raise ValueError("Latency Agent API base may use HTTP only for loopback local tests")
    raise ValueError(
        "Latency Agent API base must use HTTPS; set NIE_SLA_LATENCY_ALLOW_INSECURE_HTTP=1 only for loopback local tests"
    )


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow redirects, so credentials cannot be replayed cross-origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "Latency Agent redirects are not allowed",
            headers,
            fp,
        )


NO_REDIRECT_OPENER = urllib.request.build_opener(NoRedirectHandler())
ALLOW_INSECURE_HTTP = env_flag(
    "NIE_SLA_LATENCY_ALLOW_INSECURE_HTTP",
    "NSTATUS_LATENCY_ALLOW_INSECURE_HTTP",
    False,
)
API_BASE = validate_api_base(
    env_compat("NIE_SLA_LATENCY_API_BASE", "NSTATUS_LATENCY_API_BASE"),
    ALLOW_INSECURE_HTTP,
)
TOKEN = env_compat("NIE_SLA_LATENCY_TOKEN", "NSTATUS_LATENCY_TOKEN")
NODE_ID = env_compat("NIE_SLA_LATENCY_NODE_ID", "NSTATUS_LATENCY_NODE_ID")
INTERVAL = max(30, min(600, int(env_compat("NIE_SLA_LATENCY_INTERVAL_SEC", "NSTATUS_LATENCY_INTERVAL_SEC", "60"))))
UPDATE_INTERVAL = max(300, min(86400, int(env_compat("NIE_SLA_LATENCY_UPDATE_CHECK_SEC", "NSTATUS_LATENCY_UPDATE_CHECK_SEC", "3600"))))
INSTALL_BASE = env_compat("NIE_SLA_LATENCY_INSTALL_BASE", "NSTATUS_LATENCY_INSTALL_BASE").rstrip("/")
USER_AGENT = env_compat("NIE_SLA_LATENCY_USER_AGENT", "NSTATUS_LATENCY_USER_AGENT", "NIE-SLA-Latency/1.0")
SCRIPT_PATH = os.path.realpath(__file__)
SCRIPT_VERSION = "9"
PROBE_TIMEOUT_SEC = 1.0
MAX_RESOLVED_ADDRESSES = 8


def api(path, payload=None):
    body = None if payload is None else json.dumps(payload, separators=(",", ":")).encode()
    request = urllib.request.Request(
        API_BASE + path,
        data=body,
        headers={
            "Authorization": "Bearer " + TOKEN,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        },
        method="GET" if payload is None else "POST",
    )
    # The opener rejects redirects instead of replaying Bearer credentials to
    # a different (or downgraded) destination. Normal 2xx API calls are unchanged.
    with NO_REDIRECT_OPENER.open(request, timeout=30) as response:
        return json.load(response)


def is_public_unicast_ip(value):
    try:
        address = ipaddress.ip_address(str(value).split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address):
        mapped = address.ipv4_mapped
        if mapped is not None:
            address = mapped
    return address.is_global


def resolve_target(host, port, result_queue):
    try:
        addresses = []
        seen = set()
        for family, socktype, proto, _, sockaddr in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
            # Control-plane supplied hosts may only reach global unicast
            # addresses. The filtered IP literals below are what probe()
            # connects to; no hostname is passed to socket.connect().
            if not sockaddr or not is_public_unicast_ip(sockaddr[0]):
                continue
            key = (family, socktype, proto, sockaddr)
            if key in seen:
                continue
            seen.add(key)
            addresses.append(key)
            if len(addresses) >= MAX_RESOLVED_ADDRESSES:
                break
        result_queue.put((addresses, None))
    except (OSError, ValueError, IndexError) as error:
        result_queue.put(([], error))


def connect_address(address, started, deadline, result_queue):
    family, socktype, proto, sockaddr = address
    connection = None
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("connection timed out")
        connection = socket.socket(family, socktype, proto)
        connection.settimeout(remaining)
        connection.connect(sockaddr)
        result_queue.put((round((time.monotonic() - started) * 1000), None))
    except (OSError, ValueError) as error:
        result_queue.put((None, error))
    finally:
        if connection is not None:
            connection.close()


def probe(target):
    started = time.monotonic()
    configured_timeout = max(0.5, min(PROBE_TIMEOUT_SEC, int(target.get("timeout_ms", 1000)) / 1000))
    deadline = started + configured_timeout
    checked_at = int(time.time())
    try:
        host = str(target["target_host"]).strip()
        if host.startswith("[") and host.endswith("]"):
            host = host[1:-1]
        port = int(target["target_port"])
        resolved = queue.Queue()
        threading.Thread(target=resolve_target, args=(host, port, resolved), daemon=True).start()
        addresses, resolve_error = resolved.get(timeout=max(0.001, deadline - time.monotonic()))
        if resolve_error is not None:
            raise resolve_error
        if not addresses:
            raise OSError("no public TCP address resolved")

        connected = queue.Queue()
        for address in addresses:
            threading.Thread(target=connect_address, args=(address, started, deadline, connected), daemon=True).start()
        last_error = TimeoutError("connection timed out")
        for _ in addresses:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            latency, error = connected.get(timeout=remaining)
            if latency is not None and latency <= round(PROBE_TIMEOUT_SEC * 1000):
                return {"target_id": target["id"], "checked_at": checked_at, "latency_ms": latency, "ok": True}
            if error is not None:
                last_error = error
        raise last_error
    except (OSError, ValueError, TimeoutError, queue.Empty) as error:
        return {"target_id": target.get("id", ""), "checked_at": checked_at, "latency_ms": None, "ok": False, "error": str(error or "connection timed out")[:160]}


def run_once():
    data = api("/api/latency-agent/targets?node_id=" + urllib.parse.quote(NODE_ID))
    targets = data.get("targets", []) if data.get("ok") else []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(20, max(1, len(targets)))) as pool:
        results = list(pool.map(probe, targets))
    submitted = api("/api/latency-agent/results", {"node_id": NODE_ID, "results": results}) if results else {"ok": True, "accepted": 0}
    if not submitted.get("ok"):
        raise RuntimeError(submitted.get("error") or "Latency result submission failed")
    return {"targets": len(targets), "accepted": int(submitted.get("accepted", 0))}


def update_policy():
    return api("/api/latency-agent/update-policy?node_id=" + urllib.parse.quote(NODE_ID))


def update_if_needed():
    policy = update_policy()
    check_interval = max(300, min(86400, int(policy.get("check_interval_sec", UPDATE_INTERVAL))))
    if not policy.get("auto_update"):
        return check_interval

    script_version = str(policy.get("script_version", SCRIPT_VERSION))
    if not script_version.isdigit():
        raise RuntimeError("invalid Latency agent update version")
    expected_sha256 = str(policy.get("script_sha256", "")).strip().lower()
    if len(expected_sha256) != 64 or any(char not in "0123456789abcdef" for char in expected_sha256):
        raise RuntimeError("Latency agent update policy has no valid SHA-256")
    update_url = INSTALL_BASE + "/latency-agent.py?v=" + urllib.parse.quote(script_version)
    if urllib.parse.urlparse(update_url).scheme != "https":
        raise RuntimeError("Latency agent automatic updates require HTTPS")
    request = urllib.request.Request(
        update_url,
        headers={"Accept": "text/x-python, text/plain", "User-Agent": USER_AGENT},
        method="GET",
    )
    with NO_REDIRECT_OPENER.open(request, timeout=30) as response:
        final_url = response.geturl()
        if urllib.parse.urlparse(final_url).scheme != "https":
            raise RuntimeError("Latency agent update redirected away from HTTPS")
        candidate = response.read(1024 * 1024 + 1)
    if not candidate or len(candidate) > 1024 * 1024:
        raise RuntimeError("invalid Latency agent update size")
    candidate_sha256 = hashlib.sha256(candidate).hexdigest()
    if candidate_sha256 != expected_sha256:
        raise RuntimeError("Latency agent update SHA-256 mismatch")

    with open(SCRIPT_PATH, "rb") as current_file:
        current = current_file.read()
    if candidate_sha256 == hashlib.sha256(current).hexdigest():
        return check_interval

    source = candidate.decode("utf-8")
    compile(source, SCRIPT_PATH, "exec")
    next_path = SCRIPT_PATH + ".next"
    try:
        with open(next_path, "wb") as next_file:
            next_file.write(candidate)
            next_file.flush()
            os.fsync(next_file.fileno())
        os.chmod(next_path, 0o755)
        os.replace(next_path, SCRIPT_PATH)
    finally:
        try:
            os.unlink(next_path)
        except FileNotFoundError:
            pass

    print("Latency agent updated; restarting", flush=True)
    os.execv(sys.executable, [sys.executable, SCRIPT_PATH])
    return check_interval


def main():
    if sys.argv[1:] == ["--once"]:
        print(json.dumps({"ok": True, **run_once()}, separators=(",", ":")), flush=True)
        return
    next_update = time.monotonic()
    while True:
        started = time.monotonic()
        try:
            run_once()
        except Exception as error:
            print("latency probe cycle failed:", error, flush=True)
        now = time.monotonic()
        if now >= next_update:
            try:
                next_update = now + update_if_needed()
            except Exception as error:
                print("latency agent update check failed:", error, flush=True)
                next_update = now + UPDATE_INTERVAL
        sleep_for = min(INTERVAL - (time.monotonic() - started), next_update - time.monotonic())
        time.sleep(max(1, sleep_for))


if __name__ == "__main__":
    main()
