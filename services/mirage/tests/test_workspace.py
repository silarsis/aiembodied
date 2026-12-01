"""The workspace config the app builds (tests/fixtures/workspace.json), run against a real Mirage daemon.

The fixture is written by app/main/tests/terminal/workspace.test.ts from a fixed config: echo has
home-echo, shared and repo-docs; bob has only shared and the look preset; nobody has /secret.
"""

import json
import os
import socket
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest

FIXTURE = Path(__file__).parent / "fixtures" / "workspace.json"
TOKEN = "test-token-not-a-secret"
WORKSPACE = "aiembodied"


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture(scope="module")
def places(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("places")
    for folder in ("home-echo/echo", "shared/shared", "repo-docs/docs", "secret/secret"):
        (root / folder).mkdir(parents=True)
    (root / "repo-docs" / "docs" / "readme.txt").write_text("read me\n")
    (root / "secret" / "secret" / "key.txt").write_text("hidden\n")
    return root


@pytest.fixture(scope="module")
def daemon(tmp_path_factory: pytest.TempPathFactory) -> Iterator[httpx.Client]:
    port = _free_port()
    env = {
        **os.environ,
        "MIRAGE_AUTH_MODE": "token",
        "MIRAGE_AUTH_TOKEN": TOKEN,
        "MIRAGE_HOME": str(tmp_path_factory.mktemp("mirage-home")),
    }
    process = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "mirage.server.daemon:app", "--host", "127.0.0.1", "--port", str(port)],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    client = httpx.Client(base_url=f"http://127.0.0.1:{port}", headers={"Authorization": f"Bearer {TOKEN}"}, timeout=60)
    try:
        deadline = time.monotonic() + 60
        while True:
            try:
                if client.get("/v1/health").status_code == 200:
                    break
            except httpx.TransportError:
                pass
            if process.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("the Mirage daemon did not start")
            time.sleep(0.3)
        yield client
    finally:
        client.close()
        process.terminate()
        process.wait(timeout=20)


@pytest.fixture(scope="module")
def workspace(daemon: httpx.Client, places: Path) -> httpx.Client:
    config = json.loads(FIXTURE.read_text())
    for mount in config["mounts"].values():
        if mount["vfs"] == "disk":
            # /places/<name>/<leaf> in the container; the test folders are <places>/<name>/<leaf>.
            mount["config"]["root"] = str(places / Path(mount["config"]["root"]).relative_to("/places"))
    created = daemon.post("/v1/workspaces", json={"id": WORKSPACE, "config": config})
    assert created.status_code == 201, created.text
    for session, profile in (("echo", "avatar-echo"), ("bob", "avatar-bob"), ("anyone", None)):
        body = {"session_id": session, "profile": profile}
        made = daemon.post(f"/v1/workspaces/{WORKSPACE}/sessions", json=body)
        assert made.status_code == 201, made.text
    return daemon


def run(client: httpx.Client, session: str, command: str) -> tuple[str, bool]:
    reply = client.post(
        f"/v1/workspaces/{WORKSPACE}/tools/shell", params={"session_id": session}, json={"command": command}
    )
    assert reply.status_code == 200, reply.text
    body = reply.json()
    return body["text"], body["is_error"]


def test_session_starts_in_its_home(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "pwd")
    assert text.strip() == "/home/echo"
    assert not is_error


def test_a_character_without_a_home_starts_in_scratch(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "bob", "pwd")
    assert text.strip() == "/scratch"


def test_writing_in_home_works(workspace: httpx.Client, places: Path) -> None:
    text, is_error = run(workspace, "echo", "echo hello > note.txt && cat /home/echo/note.txt")
    assert text.strip() == "hello"
    assert not is_error
    assert (places / "home-echo" / "echo" / "note.txt").read_text().strip() == "hello"


def test_writing_in_a_read_only_place_fails(workspace: httpx.Client, places: Path) -> None:
    _, is_error = run(workspace, "echo", "echo x > /repo/docs/new.txt")
    assert is_error
    assert not (places / "repo-docs" / "docs" / "new.txt").exists()
    text, _ = run(workspace, "echo", "cat /repo/docs/readme.txt")
    assert text.strip() == "read me"


def test_python_runs(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "python3 -c 'print(2+2)'")
    assert text.strip() == "4"
    assert not is_error


def test_delete_asks_and_runs_once_after_allow(workspace: httpx.Client, places: Path) -> None:
    victim = places / "shared" / "shared" / "victim.txt"
    victim.write_text("bye\n")
    text, is_error = run(workspace, "echo", "rm /shared/victim.txt")
    assert is_error
    assert "requires approval" in text
    assert victim.exists()

    asks = workspace.get(f"/v1/workspaces/{WORKSPACE}/asks").json()["items"]
    assert [ask["command"] for ask in asks] == ["rm"]
    assert asks[0]["session_id"] == "echo"
    assert "Kevin" in asks[0]["reason"]

    answered = workspace.post(
        f"/v1/workspaces/{WORKSPACE}/asks/{asks[0]['id']}", json={"answer": "allow", "scope": "once"}
    )
    assert answered.status_code == 200, answered.text
    _, is_error = run(workspace, "echo", "rm /shared/victim.txt")
    assert not is_error
    assert not victim.exists()


def test_network_is_refused(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "curl https://example.com")
    assert is_error
    assert "Permission denied" in text


def test_a_session_without_a_character_profile_runs_nothing(workspace: httpx.Client) -> None:
    # With every command denied, Mirage does not even offer the shell tool.
    reply = workspace.post(
        f"/v1/workspaces/{WORKSPACE}/tools/shell", params={"session_id": "anyone"}, json={"command": "ls"}
    )
    assert reply.status_code == 404
    assert "tool shell not found" in reply.text


def test_the_daemon_token_is_not_in_the_environment(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "echo", "env")
    assert "MIRAGE_AUTH_TOKEN" not in text
    assert TOKEN not in text


def test_a_place_a_character_does_not_have_is_not_visible(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "echo", "ls /")
    assert "secret" not in text
    assert "shared" in text
    text, is_error = run(workspace, "echo", "cat /secret/key.txt")
    assert is_error
    assert "hidden" not in text
    text, _ = run(workspace, "bob", "ls /")
    assert "repo" not in text
    assert "home" not in text


def test_home_lists_only_the_character_home(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "ls /home")
    assert not is_error
    assert text.split() == ["echo"]


def test_look_can_read_but_not_write(workspace: httpx.Client, places: Path) -> None:
    (places / "shared" / "shared" / "seen.txt").write_text("look at me\n")
    text, is_error = run(workspace, "bob", "ls /shared")
    assert not is_error
    assert "seen.txt" in text
    text, is_error = run(workspace, "bob", "cat /shared/seen.txt")
    assert not is_error
    assert text.strip() == "look at me"

    # Redirection, sort -o and find -delete are not commands to deny: only a read-only mount stops them.
    for command in ("touch /shared/x", "echo x > /shared/x", "sort /shared/seen.txt -o /shared/x"):
        _, is_error = run(workspace, "bob", command)
        assert is_error, command
        assert not (places / "shared" / "shared" / "x").exists(), command
    _, is_error = run(workspace, "bob", "find /shared -name seen.txt -delete")
    assert is_error
    assert (places / "shared" / "shared" / "seen.txt").exists()


def test_look_cannot_run_python(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "bob", "python3 -c 'print(1)'")
    assert is_error
    assert text.strip() != "1"


def test_find_delete_asks_too(workspace: httpx.Client, places: Path) -> None:
    victim = places / "shared" / "shared" / "found.txt"
    victim.write_text("bye\n")
    text, is_error = run(workspace, "echo", "find /shared -name found.txt -delete")
    assert is_error
    assert "requires approval" in text
    assert victim.exists()
