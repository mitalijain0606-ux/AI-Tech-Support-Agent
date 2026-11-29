from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # "production" turns configuration problems that would be unsafe or broken
    # into a refusal to start (see `problems()`); development only warns.
    environment: Literal["development", "test", "production"] = "development"

    # Authentication. On by default: every session endpoint needs an API key
    # (see auth.py). Turn it off only for local development.
    auth_required: bool = True

    # Browser origins allowed to call the API from page JavaScript, comma
    # separated. Empty = none: the extension is not subject to CORS because its
    # manifest lists the backend's origin in host_permissions. "*" is for local
    # development only and is rejected in production.
    cors_allow_origins: str = ""

    # One-line embed (embed.py). Keys of these tenants may be used from ANY website (the
    # "public site key" model of Intercom/Sentry): the browser sends them, so they are public by
    # nature, and CORS adds no protection to a bearer token without cookies. Keys of every other
    # tenant still only work from CORS_ALLOW_ORIGINS (or no browser origin at all).
    embed_any_origin_tenants: str = "playground"
    # The Get started page hands out short-lived site keys of this tenant to anyone who asks:
    # a "user" key, valid this many hours, a few per address per minute and a cap per hour.
    public_site_keys_enabled: bool = True
    public_site_key_tenant: str = "playground"
    public_site_key_ttl_hours: int = 24
    public_site_keys_per_ip_per_minute: int = 3
    public_site_keys_per_hour: int = 120
    # Links on the Get started page: the broken demo store to try the snippet on, and the extension.
    demo_site_url: str = "https://brightcart-demo-store.onrender.com"
    extension_download_url: str = "https://github.com/mitalijain0606-ux/AI-Tech-Support-Agent/releases/latest/download/operon-extension.zip"

    # Requests per minute per caller (API key, else client IP). The LLM-backed
    # endpoints have their own, lower budget because each call costs money.
    rate_limit_per_minute: int = 120
    rate_limit_llm_per_minute: int = 20
    rate_limit_auth_failures_per_minute: int = 10
    # Read the client IP from X-Forwarded-For (only behind a proxy you trust), taking
    # the entry added by the Nth proxy from the right. Render: 1 hop.
    trust_forwarded_for: bool = False
    trusted_proxy_hops: int = 1
    # Shared state (rate limits, live events) across instances. Empty = in-process.
    redis_url: str = ""

    # Largest request body accepted, in bytes. The biggest legitimate payload (a full evidence bundle
    # at every schema bound) is well under 1 MB; anything larger is refused with 413 before it is read.
    max_request_body_bytes: int = 2_000_000

    log_format: Literal["text", "json"] = "text"
    log_level: str = "INFO"

    groq_api_key: str = ""
    groq_model: str = "openai/gpt-oss-120b"
    # Per-request timeout for the Groq chat/completions call.
    groq_timeout_seconds: float = 30.0
    # Groq answers 429 (rate limit) or 503 (overloaded) with a Retry-After header. Wait that
    # long and try again, at most this many times, and only when the wait is short enough
    # for a person watching the widget; otherwise fail at once with the reason.
    groq_rate_limit_retries: int = 2
    groq_rate_limit_max_wait_seconds: float = 20.0
    # An unfinished session nobody has touched for this long is closed as expired
    # (no ticket: an abandoned session is not a problem for support). 0 disables it.
    session_idle_expiry_hours: float = 24.0

    # After the embedding model fails to load (no network, blocked host,
    # corrupt cache), don't retry the download for this long: retrieval is
    # optional precedent, and a hanging download must not slow every cycle.
    embedding_retry_cooldown_seconds: float = 60.0
    # Startup waits at most this long for knowledge-base indexing (which, on a fresh
    # database, loads the embedding model and may download it). After that the server
    # opens its port anyway and indexing finishes in the background: a stalled download,
    # or another process holding the model cache's download lock, must not keep the
    # backend from serving.
    kb_startup_wait_seconds: float = 30.0
    # Small instances (Render free: 512 MB) run out of memory when ONNX embeds the whole
    # knowledge base in one 256-text batch with its memory arena on and a thread per core.
    # Low-memory mode: one thread, no arena, small batches. Slower to index, same vectors.
    embedding_low_memory: bool = False
    embedding_batch_size: int = 32

    # "combined": one grounded diagnose call per cycle (fewest calls — the free
    # tier is rate limited). "staged": separate Classify, Diagnose and Plan
    # calls, each scored on its own by eval.py. See staged.py.
    llm_pipeline: Literal["combined", "staged"] = "combined"

    # A remediation is only proposed when the diagnosis is at least this
    # confident; below it the session escalates to a human instead of acting
    # on a guess ("confidence thresholds routing to escalation").
    min_action_confidence: float = 0.5

    # Approximate token budget for the evidence shown to the model per cycle
    # (budget.py: filter, dedupe, truncate, prune, redact, then cap).
    evidence_token_budget: int = 8000

    # SQLite by default so this runs with zero external accounts. Any
    # SQLAlchemy URL works; `postgres://` / `postgresql://` URLs (what Neon and
    # Render hand out) are rewritten to the installed psycopg driver.
    database_url: str = "sqlite:///./operon.db"

    @property
    def sqlalchemy_url(self) -> str:
        url = self.database_url.strip()
        for prefix in ("postgres://", "postgresql://"):
            if url.startswith(prefix):
                return "postgresql+psycopg://" + url[len(prefix) :]
        return url

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.cors_allow_origins.split(",") if o.strip()]

    @property
    def embed_tenants(self) -> set[str]:
        return {t.strip() for t in self.embed_any_origin_tenants.split(",") if t.strip()}

    @property
    def is_sqlite(self) -> bool:
        return self.sqlalchemy_url.startswith("sqlite")

    def problems(self) -> list[tuple[str, str]]:
        """Configuration problems as (level, message); level is "error" (unsafe
        or broken: refuse to start in production) or "warning". Messages name
        the variable, never its value."""
        found: list[tuple[str, str]] = []
        prod = self.environment == "production"
        if prod and not self.auth_required:
            found.append(("error", "AUTH_REQUIRED is false: production must authenticate every session endpoint"))
        if prod and "*" in self.cors_origins:
            found.append(("error", "CORS_ALLOW_ORIGINS contains '*': production must list explicit origins (or none)"))
        if prod and not self.redis_url:
            found.append(("warning", "REDIS_URL is not set: rate limits and live events are per-instance (fine for one instance only)"))
        if prod and self.is_sqlite:
            found.append(("warning", "DATABASE_URL is SQLite: fine for a demo, but sessions are lost with the container's disk (use Postgres)"))
        if not self.groq_api_key.strip():
            found.append(("warning", "GROQ_API_KEY is not set: diagnoses use the labelled offline rule_based engine, not a language model"))
        return found


settings = Settings()
