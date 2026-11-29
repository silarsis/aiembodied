"""Exercises the actual SDK propagation plugin against a completed Reminder history."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from temporalio.testing import WorkflowEnvironment


@pytest.mark.asyncio
async def test_temporal_replay_preserves_attempt_correlation_without_new_records(
    temporal_env: WorkflowEnvironment, tmp_path: Path
) -> None:
    address = temporal_env.client.service_client.config.target_host
    script = """
import asyncio
import logging
import sys
from datetime import datetime, timedelta, timezone

from aiembodied_diagnostics import bind_context, configure_diagnostics
from aiembodied_workflows.interceptors import ActivityLogInterceptor
from aiembodied_workflows.registry import sandbox_runner
from aiembodied_workflows.timeutil import iso_z
from aiembodied_workflows.wf.simple import DueInput, Reminder
from opentelemetry import trace
from temporalio import activity
from temporalio.client import Client
from temporalio.contrib.opentelemetry import OpenTelemetryPlugin, create_tracer_provider
from temporalio.worker import Worker, Replayer

logging.basicConfig(level=logging.INFO)
configure_diagnostics("workflows", "aiembodied", "temporalio.workflow")
trace.set_tracer_provider(create_tracer_provider())

@activity.defn(name="journal")
async def journal(event: dict) -> None:
    return None

@activity.defn(name="app_act")
async def app_act(req: dict) -> dict:
    return {}

async def main():
    plugin = OpenTelemetryPlugin(add_temporal_spans=False)
    client = await Client.connect(sys.argv[1], namespace=sys.argv[2], plugins=[plugin])
    async with Worker(
        client, task_queue="agents", workflows=[Reminder], activities=[journal, app_act],
        workflow_runner=sandbox_runner(), interceptors=[ActivityLogInterceptor()],
    ):
        with bind_context({
            "traceparent": "00-e8ab9dd1c7ad456da38f13c7429e8fa3-059c9add332cecff-01",
        }):
            handle = await client.start_workflow(
                Reminder.run,
                DueInput("echo", "a private reminder", iso_z(datetime.now(timezone.utc) - timedelta(seconds=2))),
                id="diagnostic-reminder",
                task_queue="agents",
            )
        assert await handle.result() == "said"
        history = await handle.fetch_history()
    await Replayer(workflows=[Reminder], workflow_runner=sandbox_runner(), plugins=[plugin]).replay_workflow(history)
asyncio.run(main())
"""
    subprocess.run(
        [sys.executable, "-c", script, address, temporal_env.client.namespace],
        env={**os.environ, "AIEMBODIED_DIAGNOSTICS_SPOOL_DIR": str(tmp_path)},
        check=True,
        timeout=40,
    )
    text = (tmp_path / "workflows" / "diagnostics.jsonl").read_text(encoding="utf-8")
    assert "a private reminder" not in text
    records = [json.loads(line) for line in text.splitlines()]
    acts = [record for record in records if record.get("eventName") == "temporal.activity.app_act"]
    assert len(acts) == 2
    assert {record["workflowId"] for record in acts} == {"diagnostic-reminder"}
    assert len({record["workflowRunId"] for record in acts}) == 1
    assert len({record["workflowActivityId"] for record in acts}) == 2
    assert {record["workflowAttempt"] for record in acts} == {1}
    assert {record["traceId"] for record in acts} == {"e8ab9dd1c7ad456da38f13c7429e8fa3"}
