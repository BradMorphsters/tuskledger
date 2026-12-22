"""Where did this request come from, and may it be trusted without a login?

Two questions the rest of the app asks here:

  is_trusted_client(request)  Is this the laptop itself? DEV_BYPASS_AUTH, the
                              demo-cookie shortcut and first-run setup only
                              apply to trusted clients. LAN_SYNC_ENABLED binds
                              the API to 0.0.0.0 for the phone app, so without
                              this check "no login on my laptop" would mean "no
                              login for anyone on the Wi-Fi".

  rejection_reason(request)   Is a web page trying to use the user's browser to
                              reach this API? With the login skipped on the
                              laptop there is no cookie for SameSite to
                              protect, so any site could otherwise POST to
                              localhost (CSRF), or re-point its own hostname at
                              127.0.0.1 and read the replies (DNS rebinding).

The phone app is unaffected by either: it authenticates every call with
X-Device-Token (routers/mobile.py), uses an IP or .local host, and sends no
Origin header.
"""
from __future__ import annotations

import ipaddress
import os
from typing import Optional
from urllib.parse import urlsplit

from fastapi import Request

from app.config import settings

_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
# Headers a proxy or tunnel uses to say who it is forwarding for. Any
# non-loopback address in any of them means the request isn't from the laptop,
# even though the TCP peer (Vite, cloudflared) is 127.0.0.1. A client can add
# entries but can't remove the one the proxy appends, so forging these only
# ever makes a request LESS trusted.
_FORWARDED_FOR_HEADERS = ("x-forwarded-for", "x-real-ip", "cf-connecting-ip")
# Plaid posts here through a tunnel hostname; the handler checks a signature.
_HOST_CHECK_EXEMPT_PATHS = {"/api/webhooks/plaid"}


def _ip(value: str):
    try:
        ip = ipaddress.ip_address(value.strip().strip("[]").split("%", 1)[0])
    except ValueError:
        return None
    return getattr(ip, "ipv4_mapped", None) or ip


def _client_chain(request: Request) -> list[str]:
    chain = [request.client.host if request.client else ""]
    for name in _FORWARDED_FOR_HEADERS:
        for value in request.headers.getlist(name):
            chain.extend(value.split(","))
    return chain


def is_trusted_client(request: Request) -> bool:
    """True for the laptop itself. With TRUST_LAN_CLIENTS=true, private-network
    addresses count too. Anything unparseable is untrusted. RFC 7239
    `Forwarded` isn't parsed; its presence alone means "proxied", so untrusted.
    """
    if "forwarded" in request.headers:
        return False
    for entry in _client_chain(request):
        ip = _ip(entry)
        if ip is None:
            return False
        if ip.is_loopback or (settings.TRUST_LAN_CLIENTS and ip.is_private):
            continue
        return False
    return True


def bypass_applies(request: Request) -> bool:
    """Does DEV_BYPASS_AUTH cover this request? On the public demo
    (DEMO_LOCKED) it covers everyone: synthetic data, all writes blocked."""
    return settings.DEV_BYPASS_AUTH and (
        settings.DEMO_LOCKED or is_trusted_client(request)
    )


def _extra_hosts() -> set[str]:
    return {h.strip().lower() for h in settings.ALLOWED_HOSTS.split(",") if h.strip()}


def _hostname(netloc: str) -> Optional[str]:
    try:
        return urlsplit(f"//{netloc}").hostname
    except ValueError:
        return None


def _host_ok(netloc: str) -> bool:
    """Rebinding needs a DNS name the attacker controls, so IP literals,
    localhost and mDNS (.local) names are safe; other names must be listed in
    ALLOWED_HOSTS."""
    host = _hostname(netloc)
    if not host:
        return False
    host = host.rstrip(".")
    return (
        _ip(host) is not None
        or host == "localhost"
        or host.endswith((".localhost", ".local"))
        or host in _extra_hosts()
    )


def _origin_ok(request: Request, origin: str) -> bool:
    try:
        parts = urlsplit(origin)
        host, port = parts.hostname, parts.port
    except ValueError:
        return False
    if parts.scheme not in ("http", "https") or not host:
        return False  # includes the literal "null" sent by sandboxed pages
    if host in _extra_hosts():
        return True
    # Same origin: the page was served by the address it is now calling.
    # X-Forwarded-Host is what Vite's proxy saw; a cross-site page can't set it.
    served_from = {
        request.headers.get("host", "").lower(),
        request.headers.get("x-forwarded-host", "").lower(),
    }
    if parts.netloc.lower() in served_from and _host_ok(parts.netloc):
        return True
    # The laptop's own UI, whose proxy rewrites Host to the API port.
    ip = _ip(host)
    if host == "localhost" or (ip is not None and ip.is_loopback):
        web = os.environ.get("TUSKLEDGER_WEB_PORT", "3000")
        api = os.environ.get("TUSKLEDGER_PORT", "8000")
        return str(port) in {"3000", "5173", web, api}
    return False


def rejection_reason(request: Request) -> Optional[str]:
    """Why this request should be refused before routing, or None."""
    if settings.DEMO_LOCKED:
        return None  # public hostname, synthetic data, read-only gate on top
    if request.scope["path"] not in _HOST_CHECK_EXEMPT_PATHS:
        if not _host_ok(request.headers.get("host", "")):
            return ("Unrecognized Host header. If you reach Tusk Ledger through "
                    "your own domain, add it to ALLOWED_HOSTS in backend/.env.")
    origin = request.headers.get("origin")
    if request.method not in _SAFE_METHODS and origin is not None:
        if not _origin_ok(request, origin):
            return "Cross-site request blocked."
    return None
