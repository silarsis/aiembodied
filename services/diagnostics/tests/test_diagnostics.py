from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

_FIXTURE = Path(__file__).with_name("fixtures") / "record-v1.json"


def _run_service(tmp_path: Path, source: str) -> Path:
    env = {**os.environ, "AIEMBODIED_DIAGNOSTICS_SPOOL_DIR": str(tmp_path)}
    subprocess.run([sys.executable, "-c", source], env=env, check=True, timeout=15)
    return tmp_path / "speech" / "diagnostics.jsonl"


def _records(directory: Path) -> list[dict]:
    return [json.loads(line) for line in directory.read_text(encoding="utf-8").splitlines()]


def test_concurrent_requests_propagate_valid_trace_context_and_spool_metadata(tmp_path: Path) -> None:
    path = _run_service(
        tmp_path,
        """
import asyncio
import logging

import httpx
from fastapi import FastAPI
from aiembodied_diagnostics import configure_diagnostics, instrument_http, trace_headers

api = FastAPI()
log = logging.getLogger("speech_service")
configure_diagnostics("speech", "speech_service")

@api.post("/v1/speech/tts")
async def voice():
    await asyncio.sleep(0.01)
    carrier = trace_headers()
    log.warning(
        "Request refused Bearer mySecretToken",
        extra={"diagnostic_attributes": {
            "context": {"password": "password-cleartext", "transcript": "private voice", "safe": "yes"},
        }},
    )
    return carrier

async def main():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=instrument_http(api, "speech"), client=("127.0.0.1", 123)),
        base_url="http://127.0.0.1",
    ) as client:
        async def turn(trace_id, owner):
            headers = {
                "traceparent": f"00-{trace_id}-059c9add332cecff-01",
                "x-aiembodied-avatar-id": owner,
                "x-aiembodied-activity-id": "turn:60",
                "authorization": "Bearer HEADER_SHOULD_NEVER_BE_STORED",
            }
            result = await client.post("/v1/speech/tts", headers=headers)
            assert result.json()["x-aiembodied-avatar-id"] == owner
            assert result.json()["traceparent"].split("-")[1] == trace_id
        await asyncio.gather(turn("e8ab9dd1c7ad456da38f13c7429e8fa3", "echo"),
                             turn("56ec01aed3d342d39ab6f90566853dac", "sage"))
asyncio.run(main())
        """,
    )
    rows = _records(path)
    spans = [record for record in rows if record["kind"] == "span"]
    assert len(spans) == 2
    echo = next(record for record in spans if record["avatarId"] == "echo")
    fixture: dict = json.loads(_FIXTURE.read_text(encoding="utf-8"))
    dynamic = {"id", "processInstanceId", "occurredAt", "sourceSequence", "spanId", "durationMs"}
    assert {k: v for k, v in echo.items() if k not in dynamic} == {k: v for k, v in fixture.items() if k not in dynamic}
    assert echo["durationMs"] > 0
    assert (
        next(record for record in spans if record["avatarId"] == "sage")["traceId"]
        == "56ec01aed3d342d39ab6f90566853dac"
    )
    logs = [record for record in rows if record["kind"] == "log"]
    assert {record["avatarId"] for record in logs} == {"echo", "sage"}
    assert all(record["attributes"] == {"context": {"safe": "yes"}} for record in logs)
    data = path.read_bytes()
    assert b"mySecretToken" not in data and b"password-cleartext" not in data
    assert b"HEADER_SHOULD_NEVER_BE_STORED" not in data and b"private voice" not in data
    assert len({record["sourceSequence"] for record in rows}) == len(rows)


def test_spool_rotates_at_the_service_budget_and_persists_bounded_lines(tmp_path: Path) -> None:
    service = tmp_path / "speech"
    service.mkdir()
    with (service / "diagnostics.jsonl").open("wb") as stream:
        stream.truncate(20 * 1024 * 1024)
    for rotation in range(1, 5):
        (service / f"diagnostics.jsonl.{rotation}").write_text(str(rotation), encoding="utf-8")

    path = _run_service(
        tmp_path,
        """
import logging
from aiembodied_diagnostics import configure_diagnostics

configure_diagnostics("speech", "speech_service")
logging.getLogger("speech_service").warning(("😀" * 20000) + " should not extend the record")
        """,
    )
    assert (service / "diagnostics.jsonl.1").stat().st_size == 20 * 1024 * 1024
    assert (service / "diagnostics.jsonl.4").read_text(encoding="utf-8") == "3"
    assert sorted(item.name for item in service.iterdir()) == sorted(
        [path.name, *(f"{path.name}.{i}" for i in range(1, 5))]
    )
    (record,) = _records(path)
    assert record["truncated"]
    assert path.stat().st_size <= 64 * 1024


def test_spool_disk_failure_does_not_change_http_success(tmp_path: Path) -> None:
    (tmp_path / "speech").write_text("A file obstructs the spool directory", encoding="utf-8")
    _run_service(
        tmp_path,
        """
import asyncio
import logging
from aiembodied_diagnostics import configure_diagnostics, instrument_http
import httpx
from fastapi import FastAPI

configure_diagnostics("speech", "speech_service")
api = FastAPI()
@api.get("/test")
async def response():
    logging.getLogger("speech_service").warning("still works")
    return {"ok": True}

async def main():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=instrument_http(api, "speech")),
        base_url="http://test",
    ) as client:
        assert (await client.get("/test")).json() == {"ok": True}
asyncio.run(main())
        """,
    )


def test_spool_keeps_writing_after_uvicorn_style_logging_config(tmp_path: Path) -> None:
    path = _run_service(
        tmp_path,
        """
import logging
import logging.config

from aiembodied_diagnostics import configure_diagnostics

logging.basicConfig(level=logging.INFO)
configure_diagnostics("speech", "speech_service")
# What uvicorn.run does with its default log_config before serving.
logging.config.dictConfig({"version": 1, "disable_existing_loggers": False, "loggers": {"uvicorn": {"level": "INFO"}}})
logging.getLogger("speech_service").info("engines ready")
""",
    )
    assert [record["message"] for record in _records(path)] == ["engines ready"]
