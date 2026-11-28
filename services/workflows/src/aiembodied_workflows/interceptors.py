"""An activity interceptor that logs every activity start and finish with its duration and outcome."""

from __future__ import annotations

import time
from asyncio import CancelledError
from typing import Any

from aiembodied_diagnostics import bind_context, observe_span
from temporalio import activity
from temporalio.worker import ActivityInboundInterceptor, ExecuteActivityInput, Interceptor

from .logs import get_logger

log = get_logger("activity")


def describe_call(name: str, args: tuple | list) -> str:
    """A short readable summary of an activity call."""
    first = args[0] if args else None
    if name == "app_act" and isinstance(first, dict):
        return f"act {first.get('kind')} for {first.get('avatarId')}"
    if isinstance(first, dict):
        bits = [str(first[k]) for k in ("avatarId", "name", "id") if k in first]
        return f"{name} {' '.join(bits)}".strip()
    return f"{name} {first}" if isinstance(first, (str, int)) else name


class _Inbound(ActivityInboundInterceptor):
    async def execute_activity(self, input: ExecuteActivityInput) -> Any:
        info = activity.info()
        first = input.args[0] if input.args else None
        labels: dict[str, object] = {
            "activityId": f"temporal:{info.workflow_run_id}:{info.activity_id}",
            "workflowId": info.workflow_id,
            "workflowRunId": info.workflow_run_id,
            "workflowActivityId": info.activity_id,
        }
        if isinstance(first, dict):
            labels["avatarId"] = first.get("avatarId")
        # The inbound activity seam runs only when Temporal executes an attempt, outside workflow replay.
        with (
            bind_context(labels=labels),
            observe_span("workflows", f"temporal.activity.{info.activity_type}", component="workflow-activity") as span,
        ):
            span.set_attribute("temporal.activity", info.activity_type)
            span.set_attribute("workflowAttempt", info.attempt)
            try:
                return await self._execute_logged(input)
            except BaseException as error:
                error_type = getattr(error, "type", None)
                if isinstance(error, CancelledError):
                    span.set_attribute("outcome", "cancelled")
                elif error_type == "AppOffline":
                    span.set_attribute("outcome", "timeout")
                elif error_type == "ActFailed" and getattr(error, "details", ())[:1] == ("busy",):
                    span.set_attribute("outcome", "busy")
                raise

    async def _execute_logged(self, input: ExecuteActivityInput) -> Any:
        info = activity.info()
        what = describe_call(info.activity_type, input.args)
        who = info.workflow_id or "activity"
        attempt = f" (attempt {info.attempt})" if info.attempt > 1 else ""
        extra = {
            "wfid": who,
            "diagnostic_fields": {"workflowAttempt": info.attempt},
        }
        log.info("start %s%s", what, attempt, extra={**extra, "diagnostic_message": f"{info.activity_type} started"})
        t0 = time.monotonic()
        try:
            out = await super().execute_activity(input)
        except BaseException as exc:
            ms = (time.monotonic() - t0) * 1000
            kind = type(exc).__name__
            cause = getattr(exc, "type", None)
            level = log.info if cause in ("AppOffline",) else log.warning
            level(
                "failed %s -> %s%s: %s (%.0f ms)",
                what,
                kind,
                f"/{cause}" if cause else "",
                exc,
                ms,
                extra={**extra, "diagnostic_message": f"{info.activity_type} failed ({kind})"},
            )
            raise
        log.info(
            "done  %s -> ok (%.0f ms)",
            what,
            (time.monotonic() - t0) * 1000,
            extra={**extra, "diagnostic_message": f"{info.activity_type} completed"},
        )
        return out


class ActivityLogInterceptor(Interceptor):
    def intercept_activity(self, next: ActivityInboundInterceptor) -> ActivityInboundInterceptor:
        return _Inbound(next)
