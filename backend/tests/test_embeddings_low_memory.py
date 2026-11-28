"""Low-memory embedding mode (small hosts such as Render's 512 MB free plan)."""

import fastembed

from operon_backend import embeddings
from operon_backend.config import settings


class Recorder:
    calls: list = []

    def __init__(self, **kwargs):
        Recorder.calls.append(("init", kwargs))

    def embed(self, texts, batch_size=256):
        Recorder.calls.append(("embed", batch_size))
        return [embeddings.np.zeros(embeddings.EMBEDDING_DIM) for _ in texts]


def _fresh(monkeypatch, low: bool):
    Recorder.calls = []
    monkeypatch.setattr(fastembed, "TextEmbedding", Recorder)
    monkeypatch.setattr(settings, "embedding_low_memory", low)
    embeddings._load_model.cache_clear()


def test_low_memory_mode_uses_one_thread_no_arena_and_small_batches(monkeypatch):
    _fresh(monkeypatch, True)
    try:
        assert len(embeddings.embed_batch(["a"] * 20)) == 20
        init = Recorder.calls[0][1]
        assert init["threads"] == 1 and init["enable_cpu_mem_arena"] is False
        assert ("embed", 8) in Recorder.calls
    finally:
        embeddings._load_model.cache_clear()


def test_default_mode_keeps_onnx_defaults(monkeypatch):
    _fresh(monkeypatch, False)
    try:
        embeddings.embed_batch(["a", "b"])
        assert Recorder.calls[0] == ("init", {"model_name": embeddings.MODEL_NAME})
        assert ("embed", settings.embedding_batch_size) in Recorder.calls
    finally:
        embeddings._load_model.cache_clear()
