from __future__ import annotations

import json
import logging
import os
import re
import sys
import time
import traceback
import uuid
from collections.abc import Mapping
from pathlib import Path
from queue import Empty, Full, Queue
from threading import Event, Lock, Thread
from typing import BinaryIO

from .context import diagnostic_labels, safe_id, trace_fields

_RECORD_BYTES = 64 * 1024
_ROTATE_BYTES = 20 * 1024 * 1024
_BACKUPS = 4
_QUEUE_RECORDS = 512
_SECRET_KEYS = re.compile(
    r"authorization|password|passwd|credential|secret|api.?key|private.?key|cookie|"
    r"(?:access|refresh|bearer|session|auth)[_-]?token|^token$",
    re.I,
)
_CONTENT_KEYS = re.compile(
    r"^(?:content|body|input|output|data|arguments|args|result|payload|response|request|transcript|"
    r"prompt|messages|completion|toolArguments|toolResult|audio|image)$",
    re.I,
)
_SECRET_VALUES = re.compile(
    r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|"
    r"\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|"
    r"eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]+)\b",
    re.I,
)
_SECRET_ASSIGNMENT = re.compile(
    r'(["\']?(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|'
    r'secret|client[_-]?secret|private[_-]?key)["\']?\s*[:=]\s*)'
    r'(?:"[^"]*"|\'[^\']*\'|(?:Bearer|Basic)\s+[^\s,;]+|[^\s,;]+)',
    re.I,
)
_COOKIE = re.compile(r'(["\']?(?:set-cookie|cookie)["\']?\s*:\s*)[^\r\n]+', re.I)
_PASSWORD_URL = re.compile(r"(https?://[^/:\s]+:)[^/@\s]+(@)", re.I)
_PEM = re.compile(r"-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)")
_RECORD_FIELDS = {
    "kind",
    "eventName",
    "outcome",
    "durationMs",
    "workflowAttempt",
    "activityId",
    "avatarId",
    "placeId",
    "workflowId",
    "workflowRunId",
    "workflowActivityId",
    "traceId",
    "spanId",
    "parentSpanId",
    "requestId",
    "taskId",
    "transactionId",
    "eventId",
}


def redact_text(text: str, limit: int = 16_000) -> str:
    clean = _PEM.sub("[REDACTED]", text[:limit])
    clean = _PASSWORD_URL.sub(r"\1[REDACTED]\2", clean)
    clean = _COOKIE.sub(r"\1[REDACTED]", clean)
    clean = _SECRET_ASSIGNMENT.sub(r"\1[REDACTED]", clean)
    return _SECRET_VALUES.sub(lambda value: f"{value[1]} [REDACTED]" if value[1] else "[REDACTED]", clean)


def _safe_attributes(
    raw: Mapping[object, object], depth: int = 0, budget: list[int] | None = None
) -> dict[str, object]:
    if depth >= 4:
        return {"truncated": True}
    if budget is None:
        budget = [160, 20_000]
    result: dict[str, object] = {}
    for index, (key, value) in enumerate(raw.items()):
        if index >= 32 or budget[0] <= 0 or budget[1] <= 0:
            result["truncated"] = True
            break
        budget[0] -= 1
        if not isinstance(key, str) or _SECRET_KEYS.search(key) or _CONTENT_KEYS.fullmatch(key):
            continue
        clean_key = redact_text(key, 128)
        if isinstance(value, str):
            budget[1] -= min(len(value), 2000)
            result[clean_key] = redact_text(value, 2000)
        elif isinstance(value, (int, float, bool)) or value is None:
            result[clean_key] = value
        elif isinstance(value, Mapping):
            result[clean_key] = _safe_attributes(value, depth + 1, budget)
    return result


def _level(level: int) -> str:
    if level >= logging.ERROR:
        return "error"
    if level >= logging.WARNING:
        return "warn"
    return "info" if level >= logging.INFO else "debug"


class ServiceSpool(logging.Handler):
    """Redacted JSONL on a bounded queue; the service never waits for disk."""

    def __init__(self, directory: Path, service: str, namespaces: tuple[str, ...]):
        super().__init__()
        self._service = service
        self._namespaces = namespaces
        self._file = directory / service / "diagnostics.jsonl"
        self._process = str(uuid.uuid4())
        self._sequence = 0
        self._lost = 0
        self._total_lost = 0
        self._loss_lock = Lock()
        self._sequence_lock = Lock()
        self._queue: Queue[bytes] = Queue(_QUEUE_RECORDS)
        self._stopping = Event()
        self._last_error_at = float("-inf")
        self._last_reported_loss = 0
        self._writer = Thread(target=self._write, name=f"diagnostics-{service}", daemon=True)
        self._writer.start()

    def emit(self, record: logging.LogRecord) -> None:
        if not any(record.name == prefix or record.name.startswith(prefix + ".") for prefix in self._namespaces):
            return
        try:
            detail = getattr(record, "diagnostic_fields", None)
            parts = {key: detail[key] for key in _RECORD_FIELDS if key in detail} if isinstance(detail, dict) else {}
            if workflow_id := safe_id(getattr(record, "wfid", None)):
                parts["workflowId"] = workflow_id
            attributes = getattr(record, "diagnostic_attributes", None)
            data = _safe_attributes(attributes) if isinstance(attributes, Mapping) else {}
            if record.exc_info and record.exc_info[0] and record.exc_info[1]:
                data["error"] = {
                    "name": record.exc_info[0].__name__,
                    "message": redact_text(str(record.exc_info[1]), 2000),
                    "stack": redact_text("".join(traceback.format_exception(*record.exc_info)), 4000),
                }
            description = getattr(record, "diagnostic_message", None)
            self.submit(
                {
                    **diagnostic_labels(),
                    **trace_fields(),
                    **parts,
                    "occurredAt": round(record.created * 1000),
                    "component": redact_text(record.name, 256),
                    "level": _level(record.levelno),
                    "message": description if isinstance(description, str) else record.getMessage(),
                    "attributes": data,
                }
            )
        except Exception as error:
            self._drop(error)

    def submit(self, record: Mapping[str, object]) -> None:
        if self._stopping.is_set():
            return
        try:
            self._queue.put_nowait(self._encode(record))
        except Full:
            self._drop()
        except (TypeError, ValueError) as error:
            self._drop(error)

    def close(self) -> None:
        # logging.config.dictConfig (uvicorn's log_config) closes every handler it finds, then keeps
        # the ones still attached to the root. Closing must not stop the spool; stop() does that.
        super().close()

    def stop(self) -> None:
        """Flush what is queued (for up to a second) and stop writing."""
        if not self._stopping.is_set():
            self._stopping.set()
            self._writer.join(timeout=1)
        super().close()

    def _encode(self, record: Mapping[str, object]) -> bytes:
        with self._sequence_lock:
            self._sequence += 1
            source_sequence = self._sequence
        fields: dict[str, object] = {
            "schemaVersion": 1,
            "id": f"{self._process}:{source_sequence}",
            "sourceSequence": source_sequence,
            "processInstanceId": self._process,
            "service": self._service,
            "component": self._service,
            "occurredAt": time.time_ns() // 1_000_000,
            "kind": "log",
            "level": "info",
            "classification": "metadata",
            **record,
        }
        value = fields.get("message")
        fields["message"] = redact_text(value) if isinstance(value, str) else "Diagnostic event"
        if isinstance(value, str) and len(value) > 16_000:
            fields["truncated"] = True
        line = json.dumps(fields, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(line) >= _RECORD_BYTES:
            fields["message"] = redact_text(value, 4000) if isinstance(value, str) else "Diagnostic event"
            fields["attributes"] = {}
            fields["truncated"] = True
            line = json.dumps(fields, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        if len(line) >= _RECORD_BYTES:
            raise ValueError("diagnostics record exceeds maximum encoded size")
        return line + b"\n"

    def _drop(self, error: Exception | None = None) -> None:
        with self._loss_lock:
            self._lost += 1
            self._total_lost += 1
            if error is None or time.monotonic() - self._last_error_at <= 30:
                return
            self._last_error_at = time.monotonic()
        print(f"{self._service} diagnostics spool degraded: {redact_text(str(error), 600)}", file=sys.stderr)

    def _write(self) -> None:
        stream: BinaryIO | None = None
        size = 0
        try:
            while not self._stopping.is_set() or not self._queue.empty():
                try:
                    line = self._queue.get(timeout=0.2)
                except Empty:
                    continue
                try:
                    loss = self._loss_record()
                    if stream is None:
                        self._file.parent.mkdir(parents=True, exist_ok=True)
                        stream = self._file.open("ab", buffering=0)
                        size = stream.tell()
                    if size + len(line) + (len(loss) if loss else 0) > _ROTATE_BYTES:
                        stream.close()
                        stream = None
                        self._rotate()
                        stream = self._file.open("ab", buffering=0)
                        size = 0
                    if loss:
                        size += stream.write(loss)
                        with self._loss_lock:
                            self._lost = max(0, self._lost - self._last_reported_loss)
                    size += stream.write(line)
                except OSError as error:
                    if stream is not None:
                        stream.close()
                        stream = None
                    self._drop(error)
                    self._stopping.wait(0.1)
        finally:
            if stream is not None:
                stream.close()

    def _loss_record(self) -> bytes | None:
        with self._loss_lock:
            dropped, total = self._lost, self._total_lost
        if not dropped:
            return None
        self._last_reported_loss = dropped
        return self._encode(
            {
                "kind": "source-health",
                "level": "warn",
                "eventName": "spool.loss",
                "message": f"Diagnostic spool could not persist {dropped} records",
                "attributes": {"droppedRecords": dropped, "totalDroppedRecords": total, "coverageGap": True},
            }
        )

    def _rotate(self) -> None:
        for i in range(_BACKUPS, 0, -1):
            previous = self._file.with_name(f"{self._file.name}.{i - 1}") if i > 1 else self._file
            if previous.exists():
                os.replace(previous, self._file.with_name(f"{self._file.name}.{i}"))
