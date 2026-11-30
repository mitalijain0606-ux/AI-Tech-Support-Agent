"""Every diagnosis records which model and which prompt produced it."""

import re

from operon_backend import llm
from operon_backend.config import settings


def test_prompt_version_is_a_stable_hash_of_the_prompt_text():
    assert re.fullmatch(r"combined-[0-9a-f]{12}", llm.PROMPT_VERSION)
    assert llm.PROMPT_VERSION == f"combined-{llm._fingerprint(llm.SYSTEM_PROMPT)}"
    assert llm._fingerprint(llm.SYSTEM_PROMPT + " ") != llm._fingerprint(llm.SYSTEM_PROMPT)
    assert re.fullmatch(r"staged-[0-9a-f]{12}", llm.staged_prompt_version())


def test_engine_identity_follows_the_configuration(monkeypatch):
    monkeypatch.setattr(settings, "groq_api_key", "")
    assert llm.current_engine_identity() == {"engine": "rule_based", "model": None, "prompt_version": None}

    monkeypatch.setattr(settings, "groq_api_key", "test-key-not-real")
    monkeypatch.setattr(settings, "llm_pipeline", "combined")
    identity = llm.current_engine_identity()
    assert identity == {"engine": "groq", "model": settings.groq_model, "prompt_version": llm.PROMPT_VERSION}

    monkeypatch.setattr(settings, "llm_pipeline", "staged")
    assert llm.current_engine_identity()["prompt_version"] == llm.staged_prompt_version()
