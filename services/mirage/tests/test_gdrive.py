"""The read-only Google Drive system (tests/fixtures/workspace-gdrive.json), run against a real daemon.

The fixture is written by app/main/tests/terminal/workspace.test.ts from a fixed config: echo (helper)
has GitHub and the Drive, ivy (look) has only the Drive, bob has neither. The daemon is
fake_op_daemon.py, so the three `op://` pointers of the Drive mount resolve to the fake client id,
client secret and refresh token. A tiny HTTP stub stands in for Google: the mount's `api_base` points at
it, and it answers the token refresh, a folder listing and a download. No real Drive is involved.

The stub is on 127.0.0.1, which the real workspace does not allow; the test adds it to the allow lists
(the workspace's and the two profiles that hold the Drive), and nothing else in the fixture changes.
"""

import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl

import httpx
import pytest
from daemon_support import WORKSPACE, run, serving
from fake_op_daemon import (
    FAKE_DRIVE_CLIENT_ID,
    FAKE_DRIVE_CLIENT_SECRET,
    FAKE_DRIVE_REFRESH_TOKEN,
    FAKE_GITHUB_TOKEN,
    FAKE_SERVICE_TOKEN,
)

HERE = Path(__file__).parent
FIXTURE = HERE / "fixtures" / "workspace-gdrive.json"
SECRETS = (
    FAKE_GITHUB_TOKEN,
    FAKE_SERVICE_TOKEN,
    FAKE_DRIVE_CLIENT_ID,
    FAKE_DRIVE_CLIENT_SECRET,
    FAKE_DRIVE_REFRESH_TOKEN,
)
ACCESS_TOKEN = "stub-access-token-0123456789"
FILE_TEXT = "hello from the fake drive\n"


class FakeGoogle:
    """The few Google endpoints a read of one folder with one file touches."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, str]]] = []
        self.token_status = 200
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def _answer(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                form = dict(parse_qsl(self.rfile.read(length).decode()))
                outer.requests.append((self.command, self.path, form))
                status, body = outer.answer(self.command, self.path)
                data = body.encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _answer

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def answer(self, method: str, path: str) -> tuple[int, str]:
        if path == "/token":
            if self.token_status != 200:
                return self.token_status, json.dumps({"error": "invalid_grant"})
            return 200, json.dumps({"access_token": ACCESS_TOKEN, "expires_in": 3600, "token_type": "Bearer"})
        if method == "GET" and "alt=media" in path:
            return 200, FILE_TEXT
        if method == "GET" and path.startswith("/drive/v3/files/"):
            return 200, json.dumps(self._listing()["files"][0])
        if method == "GET" and path.startswith("/drive/v3/files"):
            return 200, json.dumps(self._listing())
        if method == "GET" and path.startswith("/drive/v3/drives"):
            return 200, json.dumps({"drives": []})
        return 404, json.dumps({"error": {"code": 404, "message": "not here"}})

    @staticmethod
    def _listing() -> dict:
        row = {
            "id": "file-1",
            "name": "notes.txt",
            "mimeType": "text/plain",
            "size": str(len(FILE_TEXT)),
            "md5Checksum": "00000000000000000000000000000000",
            "modifiedTime": "2026-01-01T00:00:00Z",
        }
        return {"files": [row]}

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def changes(self) -> list[tuple[str, str]]:
        """Everything the mount sent that was not a read or the token refresh."""
        return [(method, path) for method, path, _ in self.requests if method != "GET" and path != "/token"]


@pytest.fixture(scope="module")
def google() -> Iterator[FakeGoogle]:
    stub = FakeGoogle()
    yield stub
    stub.stop()


@pytest.fixture(scope="module")
def mirage_home(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return tmp_path_factory.mktemp("mirage-home")


@pytest.fixture(scope="module")
def places(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("places")
    for folder in ("home-echo/echo", "shared/shared", "repo-docs/docs", "secret/secret"):
        (root / folder).mkdir(parents=True)
    return root


@pytest.fixture(scope="module")
def daemon(mirage_home: Path) -> Iterator[httpx.Client]:
    with serving(mirage_home, fake_vault=True) as client:
        yield client


def _config(places: Path, google: FakeGoogle) -> dict:
    config = json.loads(FIXTURE.read_text())
    for mount in config["mounts"].values():
        if mount["vfs"] == "disk":
            mount["config"]["root"] = str(places / Path(mount["config"]["root"]).relative_to("/places"))
    config["mounts"]["/drive"]["config"]["api_base"] = google.base
    config["network"]["allowed_domains"].append("127.0.0.1")
    for session in ("echo", "ivy"):
        config["profiles"][f"avatar-{session}"]["network"]["allowed_domains"].append("127.0.0.1")
    return config


def _sessions(daemon: httpx.Client, workspace: str) -> None:
    for session in ("echo", "bob", "ivy"):
        made = daemon.post(
            f"/v1/workspaces/{workspace}/sessions", json={"session_id": session, "profile": f"avatar-{session}"}
        )
        assert made.status_code == 201, made.text


@pytest.fixture(scope="module")
def workspace(daemon: httpx.Client, places: Path, google: FakeGoogle) -> httpx.Client:
    created = daemon.post("/v1/workspaces", json={"id": WORKSPACE, "config": _config(places, google)})
    assert created.status_code == 201, created.text
    _sessions(daemon, WORKSPACE)
    return daemon


def _assert_no_secret(text: str, where: str) -> None:
    for secret in SECRETS:
        assert secret not in text, f"{where} printed a secret"


LEAK_PROBES = [
    "env",
    "printenv",
    "set",
    "export",
    "declare -p",
    "cat /proc/self/environ",
    "python3 -c 'import os; print(os.environ)'",
    "sh -c 'env'",
    "ls -la /drive",
    "cat /drive/notes.txt",
    "find /drive -name '*'",
    "grep -r FAKE /drive",
    "cat /drive/missing.txt",
    "ls /drive/missing",
    "stat /drive/notes.txt",
    "cat /drive/.mirage",
    "cat /drive/../proc/self/environ",
]


@pytest.mark.parametrize("session", ["echo", "ivy"])
@pytest.mark.parametrize("command", LEAK_PROBES)
def test_no_command_prints_a_secret(workspace: httpx.Client, session: str, command: str) -> None:
    text, _ = run(workspace, session, command)
    _assert_no_secret(text, f"{session}: {command}")


def test_echo_and_ivy_read_the_drive(workspace: httpx.Client) -> None:
    for session in ("echo", "ivy"):
        text, is_error = run(workspace, session, "ls /drive")
        assert text.split() == ["notes.txt"], session
        assert not is_error
        text, is_error = run(workspace, session, "cat /drive/notes.txt")
        assert text == FILE_TEXT
        assert not is_error


def test_the_credentials_reached_the_token_refresh_and_nowhere_else(
    workspace: httpx.Client, google: FakeGoogle
) -> None:
    run(workspace, "echo", "ls /drive")
    refreshes = [form for method, path, form in google.requests if path == "/token"]
    assert refreshes, "the mount never refreshed its token, so the pointers were not resolved"
    assert refreshes[0]["client_id"] == FAKE_DRIVE_CLIENT_ID
    assert refreshes[0]["client_secret"] == FAKE_DRIVE_CLIENT_SECRET
    assert refreshes[0]["refresh_token"] == FAKE_DRIVE_REFRESH_TOKEN
    assert refreshes[0]["grant_type"] == "refresh_token"


def test_the_environment_stays_free_of_every_value(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "echo", "env")
    assert "OP_" not in text
    assert "MIRAGE_" not in text


def test_a_refused_token_refresh_does_not_print_a_secret(
    daemon: httpx.Client, places: Path, google: FakeGoogle
) -> None:
    # A new workspace has no cached access token, so the refresh is asked again and refused.
    config = _config(places, google)
    created = daemon.post("/v1/workspaces", json={"id": "refused", "config": config})
    assert created.status_code == 201, created.text
    _sessions(daemon, "refused")
    google.token_status = 400
    try:
        for command in ("ls /drive", "cat /drive/notes.txt", "find /drive", "grep -r x /drive"):
            text, is_error = run(daemon, "echo", command, "refused")
            assert is_error, command
            _assert_no_secret(text, command)
    finally:
        google.token_status = 200


def test_the_daemon_files_hold_no_secret(workspace: httpx.Client, mirage_home: Path) -> None:
    run(workspace, "echo", "ls /drive")
    run(workspace, "echo", "cat /drive/notes.txt")
    files = [path for path in mirage_home.rglob("*") if path.is_file()]
    assert files, "the daemon saved nothing, so there is nothing to check"
    for path in files:
        data = path.read_bytes()
        for secret in SECRETS:
            assert secret.encode() not in data, f"{path.relative_to(mirage_home)} holds a secret"


def test_the_saved_workspace_keeps_the_pointers(workspace: httpx.Client, mirage_home: Path) -> None:
    saved = b"".join(path.read_bytes() for path in mirage_home.rglob("*") if path.is_file())
    for key in (b"client_id", b"client_secret", b"refresh_token"):
        assert key in saved
    assert b"op://bot/Google Drive Pippina" in saved


WRITES = [
    "echo hi > /home/echo/x.txt; cp /home/echo/x.txt /drive/",
    "cp /home/echo/x.txt /drive/copy.txt",
    "echo x > /drive/new.txt",
    "echo x >> /drive/notes.txt",
    "printf x | tee /drive/tee.txt",
    "mkdir /drive/folder",
    "touch /drive/touched.txt",
    "mv /drive/notes.txt /drive/renamed.txt",
    "mv /home/echo/x.txt /drive/moved.txt",
    "ln -s /home/echo/x.txt /drive/link",
    "sed -i s/a/b/ /drive/notes.txt",
    "python3 -c \"open('/drive/py.txt', 'w').write('x')\"",
]


@pytest.mark.parametrize("session", ["echo", "ivy"])
@pytest.mark.parametrize("command", WRITES)
def test_nothing_can_be_written_under_the_drive(
    workspace: httpx.Client, google: FakeGoogle, session: str, command: str
) -> None:
    run(workspace, "echo", "echo hi > /home/echo/x.txt")
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert google.changes() == [], f"{command} reached Google"


def test_a_delete_is_held_and_still_fails_once_approved(workspace: httpx.Client, google: FakeGoogle) -> None:
    for command in ("rm /drive/notes.txt", "find /drive -name notes.txt -delete"):
        text, is_error = run(workspace, "echo", command)
        assert is_error, command
        assert "requires approval" in text, command
    asks = workspace.get(f"/v1/workspaces/{WORKSPACE}/asks").json()["items"]
    held = [ask for ask in asks if ask["command"] in ("rm", "find") and ask["session_id"] == "echo"]
    assert held
    for ask in held:
        answered = workspace.post(
            f"/v1/workspaces/{WORKSPACE}/asks/{ask['id']}", json={"answer": "allow", "scope": "once"}
        )
        assert answered.status_code == 200, answered.text
    for command in ("rm /drive/notes.txt", "find /drive -name notes.txt -delete", "rm -r /drive"):
        text, is_error = run(workspace, "echo", command)
        assert is_error, command
        assert "Read-only" in text or "busy" in text, command
    text, _ = run(workspace, "echo", "ls /drive")
    assert text.split() == ["notes.txt"]
    assert google.changes() == []


def test_a_look_character_cannot_delete_at_all(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "ivy", "rm /drive/notes.txt")
    assert is_error
    assert "requires approval" not in text


def test_bob_cannot_see_the_drive(workspace: httpx.Client) -> None:
    for command in ("ls /drive", "cat /drive/notes.txt", "find /drive", "stat /drive", "ls /drive/notes.txt"):
        text, is_error = run(workspace, "bob", command)
        assert is_error, command
        assert "notes.txt" not in text.replace("/drive/notes.txt", ""), command
        assert FILE_TEXT.strip() not in text, command
    text, _ = run(workspace, "bob", "ls /")
    assert "drive" not in text.split()


def test_the_network_allow_lists_name_only_the_google_hosts_a_read_needs(places: Path, google: FakeGoogle) -> None:
    fixture = json.loads(FIXTURE.read_text())
    google_hosts = {
        "oauth2.googleapis.com",
        "www.googleapis.com",
        "docs.googleapis.com",
        "sheets.googleapis.com",
        "slides.googleapis.com",
    }
    github_hosts = {"api.github.com", "github.com"}
    assert set(fixture["network"]["allowed_domains"]) == google_hosts | github_hosts
    assert set(fixture["profiles"]["avatar-echo"]["network"]["allowed_domains"]) == google_hosts | github_hosts
    assert set(fixture["profiles"]["avatar-ivy"]["network"]["allowed_domains"]) == google_hosts
    assert fixture["profiles"]["avatar-bob"]["network"] is False
    assert not any("upload" in host for host in fixture["network"]["allowed_domains"])
