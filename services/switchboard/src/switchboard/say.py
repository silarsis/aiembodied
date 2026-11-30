"""`python -m switchboard say "text"`: say a line to the avatars as if Kevin had typed it into the app's prompt."""

from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from typing import Any, TextIO

from .send import post_events

QUIET_S = 3.0
POLL_S = 1.0
TEXT_LIMIT = 2000  # what the app's mirror keeps of a heard line (mirror.ts TEXT_LIMIT)
CLOSED = {"done", "failed", "cancelled", "expired"}

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_NOT_HEARD = 2
EXIT_NO_REPLY = 3


def build_event(text: str, *, place: str, producer: str) -> dict[str, Any]:
    kind, _, ident = producer.partition(":")
    return {
        "type": "person.say",
        "producer": {"kind": kind or "person", "id": ident or kind or "cli"},
        "to": [f"scene:{place}"],
        "payload": {"text": text},
    }


def _flat(text: str) -> str:
    # The app's mirror collapses whitespace and cuts long lines before journaling them as speech.heard.
    return " ".join(text.split())


def _is_the_line(heard: str, said: str) -> bool:
    said = _flat(said)
    if len(said) > TEXT_LIMIT:
        return heard.startswith(said[:TEXT_LIMIT])
    return heard == said


class ReplyWatcher:
    """Follows the journal for the replies to one line.

    Each avatar that answers runs its own turn: its own `speech.heard` (the line, producer person) and
    `avatar.utterance` (its reply, closing the turn) in a txn `turn:<requestId>`. So every matching
    `speech.heard` after the line was posted opens a txn to watch, and every utterance in those is a reply.
    """

    def __init__(self, text: str, out: TextIO) -> None:
        self.text = text
        self.out = out
        self.turns: dict[str, bool] = {}  # txn id -> closed
        self.replies = 0
        self.last_activity: float | None = None

    @property
    def heard(self) -> bool:
        return bool(self.turns)

    def settled(self, now: float) -> bool:
        """Every watched turn is closed and nothing new has come for a quiet while."""
        return (
            self.heard
            and all(self.turns.values())
            and self.last_activity is not None
            and now - self.last_activity >= QUIET_S
        )

    def feed(self, event: dict[str, Any], now: float) -> None:
        txn = event.get("txn") or {}
        txn_id = txn.get("id")
        if not txn_id:
            return
        payload = event.get("payload") or {}
        if event["type"] == "speech.heard" and event["producer"]["kind"] == "person":
            if txn_id not in self.turns and _is_the_line(str(payload.get("text", "")), self.text):
                self.turns[txn_id] = False
                self.last_activity = now
            return
        if txn_id not in self.turns:
            return
        self.last_activity = now
        if txn.get("state") in CLOSED:
            self.turns[txn_id] = True
        if event["type"] == "avatar.utterance":
            who = event["producer"]["id"]
            if payload.get("error"):
                print(f"{who}: (failed) {payload['error']}", file=self.out)
            elif payload.get("text"):
                print(f"{who}: {payload['text']}", file=self.out)
                self.replies += 1
            self.out.flush()


def wait_for_replies(
    url: str,
    posted_id: str,
    text: str,
    timeout: float,
    out: TextIO,
    *,
    now: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    watcher = ReplyWatcher(text, out)
    cursor = posted_id
    deadline = now() + timeout
    while True:
        query = urllib.parse.urlencode({"since": cursor, "limit": 1000})
        with urllib.request.urlopen(f"{url.rstrip('/')}/v1/events?{query}", timeout=10) as response:
            found = json.load(response)["events"]
        for event in found:
            watcher.feed(event, now())
        if found:
            cursor = found[-1]["id"]
        if watcher.settled(now()):
            return EXIT_OK if watcher.replies else EXIT_NO_REPLY
        if now() >= deadline:
            break
        sleep(POLL_S)
    if not watcher.heard:
        print(
            "The app did not pick the line up: its window may be closed, or it is not connected to the switchboard.",
            file=out,
        )
        return EXIT_NOT_HEARD
    print(f"The app heard the line but no reply came within {timeout:g} s.", file=out)
    return EXIT_OK if watcher.replies else EXIT_NO_REPLY


def run(
    url: str,
    text: str,
    *,
    place: str,
    producer: str,
    wait: bool,
    timeout: float,
    out: TextIO | None = None,
) -> int:
    stream: TextIO = sys.stdout if out is None else out
    try:
        ids = post_events(url, [build_event(text, place=place, producer=producer)])
    except urllib.error.HTTPError as error:
        print(
            f"The switchboard refused it: HTTP {error.code} {error.read().decode(errors='replace')[:300]}", file=stream
        )
        return EXIT_ERROR
    except OSError as error:
        print(f"Could not reach the switchboard at {url}: {error}", file=stream)
        return EXIT_ERROR
    posted_id = ids[0]
    print(f"Said {posted_id} to scene:{place}.", file=stream)
    if not wait:
        return EXIT_OK
    try:
        return wait_for_replies(url, posted_id, text, timeout, stream)
    except OSError as error:
        print(f"Lost the switchboard at {url}: {error}", file=stream)
        return EXIT_ERROR
