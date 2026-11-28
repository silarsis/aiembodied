from __future__ import annotations

import atexit
import ipaddress
import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

from opentelemetry import trace
from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
from opentelemetry.trace import StatusCode

from .context import bind_context, diagnostic_labels, safe_id
from .spool import ServiceSpool, redact_text

if TYPE_CHECKING:
    from starlette.types import ASGIApp, Receive, Scope, Send

_IGNORED_REQUESTS = {"/health", "/healthz", "/v1/health", "/metrics", "/docs", "/openapi.json"}
_RUNTIME: dict[str, _Recorder] = {}


class _Processor(SpanProcessor):
    def __init__(self, spool: ServiceSpool):
        self._spool = spool

    def on_start(self, span: trace.Span, parent_context: object = None) -> None:
        for key, value in diagnostic_labels().items():
            span.set_attribute(key, value)

    def on_end(self, span: ReadableSpan) -> None:
        current = span.context
        start, end = span.start_time, span.end_time
        if not current or not current.is_valid or start is None or end is None:
            return
        attributes = span.attributes or {}
        failure = span.status.status_code is StatusCode.ERROR
        details: dict[str, object] = {
            "kind": "span",
            "eventName": span.name,
            "component": str(attributes.get("component") or "http"),
            "message": span.name,
            "traceId": trace.format_trace_id(current.trace_id),
            "spanId": trace.format_span_id(current.span_id),
            "occurredAt": start // 1_000_000,
            "durationMs": max(0.0, (end - start) / 1_000_000),
            "outcome": attributes.get("outcome") or ("failed" if failure else "succeeded"),
            "level": "warn" if failure else "info",
        }
        if span.parent and span.parent.is_valid:
            details["parentSpanId"] = trace.format_span_id(span.parent.span_id)
        for key in ("activityId", "avatarId", "placeId", "workflowId", "workflowRunId", "workflowActivityId"):
            if label := safe_id(attributes.get(key)):
                details[key] = label
        attempt = attributes.get("workflowAttempt")
        if isinstance(attempt, int):
            details["workflowAttempt"] = attempt
        details["attributes"] = {
            key: attributes[key]
            for key in ("http.method", "http.status", "http.route", "temporal.activity", "error.type")
            if key in attributes
        }
        self._spool.submit(details)


class _Recorder:
    def __init__(self, directory: Path, service: str, namespaces: tuple[str, ...]):
        self.spool = ServiceSpool(directory, service, namespaces)
        self.provider = TracerProvider(shutdown_on_exit=False)
        self.provider.add_span_processor(_Processor(self.spool))
        self.tracer = self.provider.get_tracer("aiembodied.diagnostics")
        logging.getLogger().addHandler(self.spool)

    def close(self) -> None:
        self.provider.shutdown()
        logging.getLogger().removeHandler(self.spool)
        self.spool.stop()


def configure_diagnostics(service: str, *logger_namespaces: str) -> bool:
    """Attach local diagnostics to the service's existing logging when the launcher enables a spool."""
    directory = os.environ.get("AIEMBODIED_DIAGNOSTICS_SPOOL_DIR")
    if service in _RUNTIME:
        return True
    if not directory:
        return False
    try:
        recorder = _Recorder(Path(directory), service, logger_namespaces)
    except (OSError, RuntimeError) as error:
        logging.getLogger("diagnostics").warning(
            "Could not start diagnostics for %s: %s", service, redact_text(str(error))
        )
        return False
    _RUNTIME[service] = recorder

    def close() -> None:
        if _RUNTIME.pop(service, None) is recorder:
            recorder.close()

    atexit.register(close)
    return True


@contextmanager
def observe_span(service: str, name: str, *, component: str) -> Iterator[trace.Span]:
    recorder = _RUNTIME.get(service)
    tracer = recorder.tracer if recorder else trace.get_tracer("aiembodied.diagnostics")
    # Exception text can contain request content. Export type/outcome rather than SDK exception events.
    with tracer.start_as_current_span(
        name, attributes={"component": component}, record_exception=False, set_status_on_exception=False
    ) as span:
        try:
            yield span
        except BaseException as error:
            span.set_status(StatusCode.ERROR)
            span.set_attribute("error.type", type(error).__name__)
            raise


def instrument_http(app: ASGIApp, service: str) -> ASGIApp:
    if service not in _RUNTIME:
        return app

    async def observed(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope.get("path") in _IGNORED_REQUESTS:
            await app(scope, receive, send)
            return
        method = scope.get("method", "HTTP")
        path = scope.get("path", "")
        if service == "switchboard" and method == "GET" and path.startswith("/v1/txns/"):
            await app(scope, receive, send)
            return
        carrier: dict[str, str] = {}
        client = scope.get("client")
        if client and _loopback(client[0]):
            names: set[str] = set()
            for name, value in scope.get("headers", []):
                key = name.decode("ascii", "ignore").lower()
                if key not in ("traceparent", "tracestate") and not key.startswith("x-aiembodied-"):
                    continue
                if key in names:
                    carrier.pop(key, None)
                    continue
                names.add(key)
                if len(value) <= 512:
                    carrier[key] = value.decode("ascii", "replace")

        async def observed_send(message: dict) -> None:
            if message.get("type") == "http.response.start":
                status = message.get("status")
                if isinstance(status, int):
                    span.set_attribute("http.status", status)
                    if status >= 500:
                        span.set_status(StatusCode.ERROR)
            await send(message)

        with bind_context(carrier), observe_span(service, "http.request", component="http") as span:
            span.set_attribute("http.method", method)
            await app(scope, receive, observed_send)
            # Starlette only resolves the route template while handling the request.
            route = getattr(scope.get("route"), "path", None)
            if isinstance(route, str):
                span.set_attribute("http.route", route[:256])

    return observed


def _loopback(host: str) -> bool:
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False
