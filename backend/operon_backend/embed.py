"""The one-line embed: what a website needs to run Operon from a single script tag.

    <script src="https://<backend>/embed/operon.js" data-key="opk_…"></script>

- `GET /embed/operon.js` serves the bundled widget + SDK (built by sdk/scripts/build-embed.mjs).
- `GET /get-started` is the install page: create a site key, copy the snippet, watch it go live.
- `POST /api/public/site-keys` creates a short-lived *site key*: a user key of a sandbox tenant
  (PUBLIC_SITE_KEY_TENANT), rate limited per address and per hour. It is the Sentry-DSN /
  Intercom-app-id model: the key ships inside a public page, so it is public by nature.
- `POST /api/embed/hello` (sent by the snippet on load) and `GET /api/embed/status` let the Get
  started page show "Operon is live on <site>" the moment the snippet runs somewhere.

Browser origins. Keys of EMBED_ANY_ORIGIN_TENANTS may be used from any website, so the session
API answers CORS for any origin (`EmbedCorsMiddleware`, never with credentials: the API uses
bearer tokens, not cookies). Every other tenant's key is refused (403) when a browser sends it
from an origin that is not in CORS_ALLOW_ORIGINS (`check_origin`, called by authentication).
"""

from __future__ import annotations

import secrets
import threading
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session as DBSession

from operon_backend.auth import Principal, client_ip, create_api_key
from operon_backend.config import settings
from operon_backend.db import get_db

HERE = Path(__file__).resolve().parent
EMBED_FILE = HERE / "embed" / "operon.js"
GET_STARTED_DIR = HERE / "get_started"
GET_STARTED_FILES = {"index.html": "text/html", "get-started.js": "text/javascript", "get-started.css": "text/css"}
GET_STARTED_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; "
        "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
}
EMBED_HEADERS = {
    "Cache-Control": "public, max-age=300",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
}
# The API paths a website's embed calls. Only these answer CORS for any origin.
EMBED_API_PREFIXES = ("/api/sessions", "/api/embed/")
EXTENSION_SCHEMES = ("chrome-extension", "moz-extension", "safari-web-extension")


# ---- origin policy ------------------------------------------------------------------------------


def _same_host(origin: str, request: Request) -> bool:
    return urlsplit(origin).netloc.lower() == request.headers.get("host", "").lower()


def check_origin(request: Request, principal: Principal) -> None:
    """Refuse a key that a browser sent from a website it is not allowed on. No Origin header
    (curl, a server, the CLI), the backend's own pages, browser extensions and CORS_ALLOW_ORIGINS
    are always allowed; any other website only with a key of an embed tenant."""
    origin = request.headers.get("origin")
    if not origin or principal.key_id is None:
        return
    if principal.tenant_id in settings.embed_tenants:
        return
    if origin in settings.cors_origins or "*" in settings.cors_origins:
        return
    if urlsplit(origin).scheme in EXTENSION_SCHEMES or _same_host(origin, request):
        return
    raise HTTPException(
        status_code=403,
        detail="This key can't be used from this website. Use a site key from /get-started, or add the site to CORS_ALLOW_ORIGINS.",
    )


class EmbedCorsMiddleware:
    """CORS for the embed API from any website: preflights are answered here, and the actual
    responses get Access-Control-Allow-Origin for the calling origin. Origins listed in
    CORS_ALLOW_ORIGINS pass through untouched to the normal CORS middleware. Never sets
    Allow-Credentials. Which keys a website may use is decided by `check_origin`."""

    def __init__(self, app):
        self.app = app

    def _applies(self, scope) -> str | None:
        if scope["type"] != "http" or not scope["path"].startswith(EMBED_API_PREFIXES):
            return None
        origin = dict(scope.get("headers") or []).get(b"origin", b"").decode("latin-1")
        if not origin or origin in settings.cors_origins:
            return None
        parts = urlsplit(origin)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            return None
        return origin

    async def __call__(self, scope, receive, send):
        origin = self._applies(scope)
        if origin is None:
            return await self.app(scope, receive, send)
        cors = [
            (b"access-control-allow-origin", origin.encode("latin-1")),
            (b"vary", b"Origin"),
            (b"access-control-expose-headers", b"X-Request-ID, Retry-After"),
        ]
        headers = dict(scope.get("headers") or [])
        if scope["method"] == "OPTIONS" and b"access-control-request-method" in headers:
            await send({"type": "http.response.start", "status": 204, "headers": cors + [
                (b"access-control-allow-methods", b"GET, POST, OPTIONS"),
                (b"access-control-allow-headers", b"Authorization, Content-Type, X-Request-ID"),
                (b"access-control-max-age", b"600"),
            ]})
            await send({"type": "http.response.body", "body": b""})
            return

        async def with_cors(message):
            if message["type"] == "http.response.start":
                kept = [(k, v) for k, v in message.get("headers", []) if not k.lower().startswith(b"access-control-") and k.lower() != b"vary"]
                message = {**message, "headers": kept + cors}
            await send(message)

        await self.app(scope, receive, with_cors)


# ---- site keys -----------------------------------------------------------------------------------


class _HourlyCap:
    """A global cap on site keys handed out per rolling hour (in-process)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._times: list[float] = []

    def take(self, limit: int) -> bool:
        now = time.time()
        with self._lock:
            self._times = [t for t in self._times if now - t < 3600]
            if len(self._times) >= limit:
                return False
            self._times.append(now)
            return True

    def reset(self) -> None:
        with self._lock:
            self._times.clear()


hourly_cap = _HourlyCap()
# key id -> {"origin", "host", "title", "seen_at"}: where a site key's snippet last ran. In-process
# and best effort (it only drives the "installed" badge on the Get started page).
_installs: dict[str, dict] = {}
_installs_lock = threading.Lock()


class HelloRequest(BaseModel):
    title: str = Field(default="", max_length=200)


def _clean_origin(raw: str | None) -> str | None:
    if not raw:
        return None
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https") or not parts.netloc or len(raw) > 300:
        return None
    return f"{parts.scheme}://{parts.netloc}"


def register(app: FastAPI) -> None:
    from operon_backend.ratelimit import limiter, rate_limited  # local: ratelimit imports auth

    @app.get("/embed/operon.js", include_in_schema=False)
    async def embed_script():
        if not EMBED_FILE.exists():
            raise HTTPException(status_code=404, detail="Embed bundle not built")
        return FileResponse(EMBED_FILE, media_type="text/javascript", headers=EMBED_HEADERS)

    @app.get("/", include_in_schema=False)
    async def home():
        # The site's front door is the Get started page (it doubles as the product landing page).
        return RedirectResponse("/get-started", status_code=307)

    @app.get("/get-started", include_in_schema=False)
    @app.get("/get-started/{name}", include_in_schema=False)
    async def get_started(name: str = "index.html"):
        if name not in GET_STARTED_FILES:
            raise HTTPException(status_code=404, detail="Not found")
        return FileResponse(GET_STARTED_DIR / name, media_type=GET_STARTED_FILES[name], headers=GET_STARTED_HEADERS)

    @app.get("/api/public/info", include_in_schema=False)
    async def public_info():
        return {
            "site_keys": settings.public_site_keys_enabled,
            "site_key_ttl_hours": settings.public_site_key_ttl_hours,
            "demo_site_url": settings.demo_site_url,
            "extension_download_url": settings.extension_download_url,
        }

    @app.post("/api/public/site-keys", include_in_schema=False)
    async def create_site_key(request: Request, db: DBSession = Depends(get_db)):
        if not settings.public_site_keys_enabled:
            raise HTTPException(status_code=404, detail="Not found")
        origin = request.headers.get("origin")
        if origin and not _same_host(origin, request):
            raise HTTPException(status_code=403, detail="Site keys are created on the Get started page")
        allowed, retry_after = limiter.hit(f"sitekey:{client_ip(request)}", settings.public_site_keys_per_ip_per_minute)
        if not allowed or not hourly_cap.take(settings.public_site_keys_per_hour):
            raise HTTPException(status_code=429, detail="Too many site keys requested; try again shortly", headers={"Retry-After": str(retry_after or 60)})
        expires_at = datetime.now(UTC) + timedelta(hours=max(1, settings.public_site_key_ttl_hours))
        token, row = create_api_key(
            db, settings.public_site_key_tenant, f"site-{secrets.token_hex(4)}", role="user", label="get-started site key", expires_at=expires_at
        )
        return {"key": token, "key_id": row.id, "expires_at": expires_at.isoformat().replace("+00:00", "Z"), "tenant": settings.public_site_key_tenant}

    @app.post("/api/embed/hello", include_in_schema=False)
    async def embed_hello(body: HelloRequest, request: Request, principal: Principal = Depends(rate_limited())):
        origin = _clean_origin(request.headers.get("origin"))
        if origin and principal.key_id:
            with _installs_lock:
                _installs[principal.key_id] = {
                    "origin": origin,
                    "host": urlsplit(origin).netloc,
                    "title": body.title[:120],
                    "seen_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                }
        return {"ok": True}

    @app.get("/api/embed/status", include_in_schema=False)
    async def embed_status(principal: Principal = Depends(rate_limited())):
        with _installs_lock:
            seen = _installs.get(principal.key_id or "")
        return {"installed": seen is not None, **(seen or {})}
