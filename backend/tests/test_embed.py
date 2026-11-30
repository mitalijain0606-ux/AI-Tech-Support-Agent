"""The one-line embed: the served bundle, site keys, the per-tenant origin policy, the install check."""

import pytest
from starlette.testclient import TestClient

from auth_helpers import mint
from flow_helpers import CAPABILITIES
from operon_backend import embed
from operon_backend.config import settings
from operon_backend.main import app

client = TestClient(app)
NEW = {"user_issue": "my cart won't load", "provider_capabilities": CAPABILITIES}
SHOP = "https://shop.example"


@pytest.fixture(autouse=True)
def auth_on(monkeypatch):
    monkeypatch.setattr(settings, "auth_required", True)
    embed.hourly_cap.reset()
    yield
    embed.hourly_cap.reset()


def site_key() -> dict[str, str]:
    res = client.post("/api/public/site-keys")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["key"].startswith("opk_") and body["tenant"] == settings.public_site_key_tenant and body["expires_at"].endswith("Z")
    return {"Authorization": f"Bearer {body['key']}"}


def test_the_embed_script_and_the_get_started_page_are_served():
    js = client.get("/embed/operon.js")
    assert js.status_code == 200 and js.headers["content-type"].startswith("text/javascript")
    assert js.headers["access-control-allow-origin"] == "*" and "operon-probe:" in js.text
    page = client.get("/get-started")
    assert page.status_code == 200 and "one line" in page.text
    assert "frame-ancestors 'none'" in page.headers["content-security-policy"]
    assert client.get("/get-started/get-started.js").status_code == 200
    assert client.get("/get-started/../main.py").status_code == 404
    home = client.get("/", follow_redirects=False)
    assert home.status_code == 307 and home.headers["location"] == "/get-started"
    info = client.get("/api/public/info").json()
    assert info["site_keys"] is True and info["demo_site_url"].startswith("https://")


def test_a_site_key_works_from_any_website_with_cors():
    headers = site_key()
    pre = client.options("/api/sessions", headers={"Origin": SHOP, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type"})
    assert pre.status_code == 204 and pre.headers["access-control-allow-origin"] == SHOP
    assert "authorization" in pre.headers["access-control-allow-headers"].lower()
    assert "access-control-allow-credentials" not in pre.headers
    res = client.post("/api/sessions", json=NEW, headers={**headers, "Origin": SHOP})
    assert res.status_code == 200, res.text
    assert res.headers["access-control-allow-origin"] == SHOP and "access-control-allow-credentials" not in res.headers


def test_other_tenants_keys_are_refused_from_websites_that_are_not_allowed():
    headers = mint("acme", "alice")
    refused = client.post("/api/sessions", json=NEW, headers={**headers, "Origin": SHOP})
    assert refused.status_code == 403
    # Without a browser origin (server, CLI), from a browser extension, and from an allowed origin it works.
    assert client.post("/api/sessions", json=NEW, headers=headers).status_code == 200
    assert client.post("/api/sessions", json=NEW, headers={**headers, "Origin": "chrome-extension://abcdefghijklmnop"}).status_code == 200


def test_allowed_origins_keep_working_for_every_tenant(monkeypatch):
    monkeypatch.setattr(settings, "cors_allow_origins", SHOP)
    assert client.post("/api/sessions", json=NEW, headers={**mint("acme", "bob"), "Origin": SHOP}).status_code == 200


def test_the_install_check_reports_where_the_snippet_ran():
    headers = site_key()
    assert client.get("/api/embed/status", headers=headers).json() == {"installed": False}
    assert client.post("/api/embed/hello", json={"title": "Brightcart"}, headers={**headers, "Origin": SHOP}).status_code == 200
    status = client.get("/api/embed/status", headers=headers).json()
    assert status["installed"] is True and status["host"] == "shop.example" and status["title"] == "Brightcart"
    assert client.get("/api/embed/status").status_code == 401


def test_site_keys_are_rate_limited_and_can_be_switched_off(monkeypatch):
    monkeypatch.setattr(settings, "public_site_keys_per_ip_per_minute", 2)
    assert client.post("/api/public/site-keys").status_code == 200
    assert client.post("/api/public/site-keys").status_code == 200
    assert client.post("/api/public/site-keys").status_code == 429
    monkeypatch.setattr(settings, "public_site_keys_enabled", False)
    assert client.post("/api/public/site-keys").status_code == 404


def test_site_keys_are_only_handed_out_to_the_get_started_page():
    assert client.post("/api/public/site-keys", headers={"Origin": "https://evil.example"}).status_code == 403


def test_a_site_key_is_an_ordinary_user_key_of_the_sandbox_tenant():
    headers = site_key()
    assert client.get("/api/admin/keys", headers=headers).status_code == 403
    session = client.post("/api/sessions", json=NEW, headers=headers).json()
    other = mint("acme", "carol")
    assert client.get(f"/api/sessions/{session['session_id']}", headers=other).status_code == 404
