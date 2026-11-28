"""Only trusted internal boundaries carry these diagnostic identifiers."""

from __future__ import annotations

import re
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from contextvars import ContextVar

from opentelemetry import context, trace
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

_TRACE = TraceContextTextMapPropagator()
_FIELDS = {
    "activityId": "x-aiembodied-activity-id",
    "avatarId": "x-aiembodied-avatar-id",
    "placeId": "x-aiembodied-place-id",
    "workflowId": "x-aiembodied-workflow-id",
    "workflowRunId": "x-aiembodied-workflow-run-id",
    "workflowActivityId": "x-aiembodied-workflow-activity-id",
}
_ID = re.compile(r"^[A-Za-z0-9_:/.-]{1,256}$")
_LABELS: ContextVar[dict[str, str] | None] = ContextVar("diagnostic_labels", default=None)


def safe_id(value: object) -> str | None:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        return None
    return value


def diagnostic_labels() -> dict[str, str]:
    return dict(_LABELS.get() or {})


def trace_fields() -> dict[str, str]:
    context = trace.get_current_span().get_span_context()
    if not context.is_valid:
        return {}
    return {"traceId": trace.format_trace_id(context.trace_id), "spanId": trace.format_span_id(context.span_id)}


def trace_headers() -> dict[str, str]:
    carrier: dict[str, str] = {}
    _TRACE.inject(carrier)
    labels = _LABELS.get() or {}
    for field, header in _FIELDS.items():
        if label := labels.get(field):
            carrier[header] = label
    return carrier


@contextmanager
def bind_context(
    headers: Mapping[str, str] | None = None, labels: Mapping[str, object] | None = None
) -> Iterator[None]:
    existing = diagnostic_labels()
    if headers is not None:
        for field, header in _FIELDS.items():
            if label := safe_id(headers.get(header)):
                existing[field] = label
    if labels is not None:
        for field in _FIELDS:
            if label := safe_id(labels.get(field)):
                existing[field] = label
    label_token = _LABELS.set(existing)
    trace_token = context.attach(_TRACE.extract(dict(headers), context.Context())) if headers is not None else None
    try:
        yield
    finally:
        if trace_token is not None:
            context.detach(trace_token)
        _LABELS.reset(label_token)
