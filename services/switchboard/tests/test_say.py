import io
import urllib.parse

import pytest
from conftest import ev
from switchboard import say


def test_build_event_is_a_person_line_for_the_place():
    event = say.build_event("Sage, what do you think?", place="home", producer="person:cli")
    assert event == {
        "type": "person.say",
        "producer": {"kind": "person", "id": "cli"},
        "to": ["scene:home"],
        "payload": {"text": "Sage, what do you think?"},
    }


def test_unreachable_switchboard_is_reported():
    out = io.StringIO()
    code = say.run("http://127.0.0.1:1", "hi", place="home", producer="person:cli", wait=False, timeout=1, out=out)
    assert code == 1 and "Could not reach" in out.getvalue()


class Reply(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


@pytest.fixture
def journal(client, monkeypatch):
    """Routes the CLI's HTTP calls to the test app."""

    def fake_open(request, timeout):
        if isinstance(request, str):
            parsed = urllib.parse.urlparse(request)
            return Reply(client.get(f"{parsed.path}?{parsed.query}").content)
        r = client.post("/v1/events", content=request.data, headers={"content-type": "application/json"})
        return Reply(r.content)

    monkeypatch.setattr(say.urllib.request, "urlopen", fake_open)
    return client


class Clock:
    """Time that only moves when the CLI sleeps; `script` maps a time to events published when it is reached."""

    def __init__(self, publish, script):
        self.t = 0.0
        self.publish = publish
        self.script = dict(script)

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += seconds
        for at in sorted(k for k in self.script if k <= self.t):
            self.publish(*self.script.pop(at))


def turn(txn, text, *, state="open"):
    return ev("speech.heard", "person:kevin", ["avatar:echo"], txn={"id": txn, "state": state}, payload={"text": text})


def reply(txn, avatar, text, state="done"):
    return ev(
        "avatar.utterance",
        f"avatar:{avatar}",
        ["person:kevin"],
        txn={"id": txn, "state": state},
        payload={"text": text},
    )


def wait(journal, publish, script, text="Everyone, hello", timeout=60):
    (posted,) = publish(ev("person.say", "person:cli", ["scene:home"], payload={"text": text}))
    clock = Clock(publish, script)
    out = io.StringIO()
    code = say.wait_for_replies("http://x", posted, text, timeout, out, now=clock.now, sleep=clock.sleep)
    return code, out.getvalue()


def test_prints_every_avatars_reply_until_the_turns_settle(journal, publish):
    script = {
        1: [
            turn("turn:a", "Everyone, hello"),
            turn("turn:b", "Everyone, hello"),
            turn("turn:other", "something else"),
            reply("turn:other", "mei", "ignored"),
        ],
        2: [reply("turn:a", "echo", "Hello Kevin")],
        5: [reply("turn:b", "sage", "Hi there")],
    }
    code, out = wait(journal, publish, script)
    assert code == 0
    assert out.splitlines() == ["echo: Hello Kevin", "sage: Hi there"]


def test_waits_for_a_slow_avatar_even_after_the_first_closed(journal, publish):
    script = {
        1: [turn("turn:a", "Everyone, hello"), turn("turn:b", "Everyone, hello")],
        2: [reply("turn:a", "echo", "Hi")],
    }
    script[30] = [reply("turn:b", "sage", "Sorry, late")]
    code, out = wait(journal, publish, script)
    assert code == 0 and "sage: Sorry, late" in out


def test_not_heard_means_the_app_did_not_pick_it_up(journal, publish):
    code, out = wait(journal, publish, {}, timeout=5)
    assert code == 2 and "did not pick the line up" in out


def test_heard_but_no_reply(journal, publish):
    code, out = wait(journal, publish, {1: [turn("turn:a", "Everyone, hello")]}, timeout=10)
    assert code == 3 and "no reply" in out


def test_failed_turn_with_no_text_is_not_a_reply(journal, publish):
    failed = ev(
        "avatar.utterance",
        "avatar:echo",
        ["person:kevin"],
        txn={"id": "turn:a", "state": "failed"},
        payload={"text": "", "error": "model down"},
    )
    code, out = wait(journal, publish, {1: [turn("turn:a", "Everyone, hello")], 2: [failed]})
    assert code == 3 and "echo: (failed) model down" in out


def test_the_heard_line_is_matched_after_the_app_flattens_and_clips_it(journal, publish):
    text = "first line\n\nsecond   line"
    script = {1: [turn("turn:a", "first line second line")], 2: [reply("turn:a", "echo", "ok")]}
    code, _ = wait(journal, publish, script, text=text)
    assert code == 0
    long_text = "x" * 3000
    script = {1: [turn("turn:c", "x" * 2000 + "…")], 2: [reply("turn:c", "echo", "long")]}
    code, _ = wait(journal, publish, script, text=long_text)
    assert code == 0


def test_run_posts_the_line_and_waits(journal, monkeypatch):
    seen = {}

    def fake_wait(url, posted_id, text, timeout, out):
        seen.update(posted_id=posted_id, text=text, timeout=timeout)
        return 0

    monkeypatch.setattr(say, "wait_for_replies", fake_wait)
    out = io.StringIO()
    code = say.run("http://x", "hello", place="home", producer="person:cli", wait=True, timeout=9, out=out)
    assert code == 0 and seen["text"] == "hello" and seen["timeout"] == 9
    stored = journal.get("/v1/events").json()["events"]
    assert [e["type"] for e in stored] == ["person.say"] and stored[0]["id"] == seen["posted_id"]
    assert stored[0]["to"] == ["scene:home"]
