"""`python -m switchboard send "text"`: put one message in an avatar's inbox, for trying the bus by hand."""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from typing import Any


def build_event(text: str, *, to: str, source: str, urgent: bool, type_: str, producer: str) -> dict[str, Any]:
    kind, _, ident = producer.partition(":")
    return {
        "type": type_,
        "producer": {"kind": kind or "person", "id": ident or kind or "cli"},
        "to": [to],
        "priority": "urgent" if urgent else "normal",
        "payload": {"text": text, "source": source},
    }


def post_events(url: str, events: list[dict[str, Any]]) -> list[str]:
    """Publish events and return their ids; raises HTTPError (refused) or OSError (unreachable)."""
    request = urllib.request.Request(
        url.rstrip("/") + "/v1/events",
        data=json.dumps({"events": events}).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.load(response).get("ids", [])


def run(
    url: str, text: str, *, to: str, source: str, urgent: bool, type_: str, producer: str, out: Any | None = None
) -> int:
    out = out or sys.stdout
    try:
        ids = post_events(url, [build_event(text, to=to, source=source, urgent=urgent, type_=type_, producer=producer)])
    except urllib.error.HTTPError as error:
        print(f"The switchboard refused it: HTTP {error.code} {error.read().decode(errors='replace')[:300]}", file=out)
        return 1
    except OSError as error:
        print(f"Could not reach the switchboard at {url}: {error}", file=out)
        return 1
    print(f"Sent {ids[0] if ids else 'it'} to {to} ({type_}, {'urgent' if urgent else 'normal'}).", file=out)
    return 0
