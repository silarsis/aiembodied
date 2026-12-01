"""A session outlives the workspace that made it (Mirage 0.1.0), so the app starts each one anew.

Mirage keeps workspaces and their sessions in MIRAGE_HOME. After the daemon restarts on the same
home, creating the workspace again brings the saved sessions back, and a session keeps the profile
rules it was made with: the app's new profile rules do not reach it. MirageClient.freshSession
(app/main/src/terminal/client.ts) therefore deletes the session, tolerating 404, and creates it again.
"""

from pathlib import Path

import httpx
import pytest
from daemon_support import run, serving

WS = "stale"


def _config(cat_rule: object) -> dict:
    return {
        "mounts": {"/scratch": {"vfs": "ram", "mode": "exec"}},
        "profiles": {
            "nobody": {"commands": {"*": "deny"}},
            "avatar-echo": {"commands": {"*": "allow", "cat": cat_rule}},
        },
        "profile": "nobody",
    }


DENY = {"decision": "deny", "reason": "profile A denies cat"}
LINE = "echo hi > /scratch/a; cat /scratch/a"


def _session(client: httpx.Client) -> httpx.Response:
    return client.post(f"/v1/workspaces/{WS}/sessions", json={"session_id": "echo", "profile": "avatar-echo"})


@pytest.fixture
def after_a_restart(tmp_path: Path) -> httpx.Client:
    """Profile A's workspace and session were made, the daemon restarted, and the app builds profile B's."""
    with serving(tmp_path, fake_vault=False) as first:
        assert first.post("/v1/workspaces", json={"id": WS, "config": _config(DENY)}).status_code == 201
        assert _session(first).status_code == 201
        text, _ = run(first, "echo", LINE, WS)
        assert "profile A denies cat" in text
    with serving(tmp_path, fake_vault=False) as second:
        # What createOrReplaceWorkspace does: create, and on a 409 delete and create.
        created = second.post("/v1/workspaces", json={"id": WS, "config": _config("allow")})
        if created.status_code == 409:
            assert second.delete(f"/v1/workspaces/{WS}").status_code == 200
            created = second.post("/v1/workspaces", json={"id": WS, "config": _config("allow")})
        assert created.status_code == 201, created.text
        yield second


def test_a_session_from_before_the_restart_is_still_there_with_the_old_rules(after_a_restart: httpx.Client) -> None:
    sessions = after_a_restart.get(f"/v1/workspaces/{WS}/sessions").json()["items"]
    assert "echo" in [session["session_id"] for session in sessions]
    assert _session(after_a_restart).status_code == 409
    text, is_error = run(after_a_restart, "echo", LINE, WS)
    assert is_error
    assert "profile A denies cat" in text


def test_deleting_the_session_and_creating_it_again_gives_the_new_rules(after_a_restart: httpx.Client) -> None:
    assert after_a_restart.delete(f"/v1/workspaces/{WS}/sessions/echo").status_code == 200
    assert _session(after_a_restart).status_code == 201
    text, is_error = run(after_a_restart, "echo", LINE, WS)
    assert text == "hi\n"
    assert not is_error


def test_deleting_a_session_that_does_not_exist_is_a_404(after_a_restart: httpx.Client) -> None:
    assert after_a_restart.delete(f"/v1/workspaces/{WS}/sessions/nobody-made-this").status_code == 404
