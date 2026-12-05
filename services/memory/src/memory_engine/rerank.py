"""A cross-encoder that re-scores search candidates against the query.

Embeddings compare a query and a text separately; a cross-encoder reads them together, which
is slower (a model pass per candidate) but judges relevance much better. So it only reorders
the few candidates search already found, and only for searches someone asked for, not the
automatic recall on every voice turn.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Protocol

from .embed import LazyFastEmbedModel

# Long texts are cut before scoring, to bound CPU time.
MAX_CHARS = 2000
DEFAULT_MODEL = "jinaai/jina-reranker-v1-turbo-en"


class Reranker(Protocol):
    name: str
    failure: str | None

    def score(self, query: str, texts: Sequence[str]) -> list[float]:
        """One score per text, higher meaning more relevant. Scores are logits, not 0..1."""
        ...


class FastEmbedReranker(LazyFastEmbedModel):
    """A local ONNX cross-encoder on the CPU, downloaded once on first use."""

    _label = "rerank model"

    def __init__(self, model: str = DEFAULT_MODEL, cache_dir: str | None = None):
        super().__init__(model, cache_dir)

    def _build(self):
        from fastembed.rerank.cross_encoder import TextCrossEncoder

        return TextCrossEncoder(model_name=self.name, cache_dir=self._cache_dir)

    def score(self, query: str, texts: Sequence[str]) -> list[float]:
        model = self._load()
        return [float(x) for x in model.rerank(query, [text[:MAX_CHARS] for text in texts], batch_size=16)]


def make_reranker(kind: str, model: str | None = None) -> Reranker | None:
    """kind: fastembed (default) or off (search keeps its fused order)."""
    if kind == "off":
        return None
    if kind == "fastembed":
        return FastEmbedReranker(model or DEFAULT_MODEL)
    raise ValueError(f"unknown reranker {kind!r}")
