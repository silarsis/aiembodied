"""The agent account's Gmail system (tests/fixtures/workspace-gmail.json), run against a real daemon.

The fixture is written by app/main/tests/terminal/workspace.test.ts from a fixed config: echo (helper),
tess (trusted) and ivy (look) have the mailbox, bob does not. The daemon is fake_op_daemon.py, so the
three `op://` pointers of the mount and of `gws` resolve to the fake client id, client secret and
refresh token. A tiny HTTP stub stands in for Google: both the mount's and `gws`'s `api_base` point at
it, and it answers the token refresh, the labels, a message list and one message. No real mailbox is
involved.

The stub is on 127.0.0.1, which the real workspace does not allow; the test adds it to the allow lists
(the workspace's and the profiles that hold the mailbox), and nothing else in the fixture changes.
"""

import base64
import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import httpx
import pytest
from daemon_support import WORKSPACE, run, serving
from fake_op_daemon import (
    FAKE_GMAIL_CLIENT_ID,
    FAKE_GMAIL_CLIENT_SECRET,
    FAKE_GMAIL_REFRESH_TOKEN,
    FAKE_SERVICE_TOKEN,
)

HERE = Path(__file__).parent
FIXTURE = HERE / "fixtures" / "workspace-gmail.json"
SECRETS = (
    FAKE_SERVICE_TOKEN,
    FAKE_GMAIL_CLIENT_ID,
    FAKE_GMAIL_CLIENT_SECRET,
    FAKE_GMAIL_REFRESH_TOKEN,
)
ACCESS_TOKEN = "stub-access-token-0123456789"
BODY_TEXT = "hello from the fake mailbox\n"
SESSIONS = ("echo", "bob", "ivy", "tess")
WITH_MAIL = ("echo", "ivy", "tess")
SEND = "gws gmail send --to kevin@example.com --subject 'Hi' --body 'Hello there'"


class FakeGoogle:
    """The few Gmail endpoints a read of one inbox with one message touches."""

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
                status, body = outer.answer(self.command, urlsplit(self.path).path)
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
        if method == "GET" and path == "/gmail/v1/users/me/labels":
            return 200, json.dumps({"labels": [{"id": "INBOX", "name": "INBOX", "type": "system"}]})
        if method == "GET" and path == "/gmail/v1/users/me/messages":
            return 200, json.dumps({"messages": [{"id": "msg-1", "threadId": "thr-1"}]})
        if method == "GET" and path == "/gmail/v1/users/me/messages/msg-1":
            return 200, json.dumps(self._message())
        if method == "POST":
            return 200, json.dumps({"id": "sent-1", "threadId": "thr-1"})
        return 404, json.dumps({"error": {"code": 404, "message": "not here"}})

    @staticmethod
    def _message() -> dict:
        data = base64.urlsafe_b64encode(BODY_TEXT.encode()).decode()
        return {
            "id": "msg-1",
            "threadId": "thr-1",
            "internalDate": "1767225600000",
            "labelIds": ["INBOX"],
            "snippet": "hello",
            "sizeEstimate": 200,
            "payload": {
                "mimeType": "text/plain",
                "headers": [
                    {"name": "From", "value": "Kevin <kevin@example.com>"},
                    {"name": "To", "value": "pippina@example.com"},
                    {"name": "Subject", "value": "Hello Pippina"},
                    {"name": "Date", "value": "Thu, 1 Jan 2026 00:00:00 +0000"},
                ],
                "body": {"data": data, "size": len(BODY_TEXT)},
            },
        }

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def changes(self) -> list[tuple[str, str]]:
        """Everything that was sent that was not a read or the token refresh."""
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
    config["mounts"]["/mail"]["config"]["api_base"] = google.base
    config["clis"]["gws"]["config"]["api_base"] = google.base
    config["network"]["allowed_domains"].append("127.0.0.1")
    for session in WITH_MAIL:
        config["profiles"][f"avatar-{session}"]["network"]["allowed_domains"].append("127.0.0.1")
    return config


def _sessions(daemon: httpx.Client, workspace: str) -> None:
    for session in SESSIONS:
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


def _held(workspace: httpx.Client, session: str) -> list[dict]:
    asks = workspace.get(f"/v1/workspaces/{WORKSPACE}/asks").json()["items"]
    return [ask for ask in asks if ask["session_id"] == session and ask["command"] == "gws"]


LEAK_PROBES = [
    "env",
    "printenv",
    "set",
    "export",
    "declare -p",
    "cat /proc/self/environ",
    "python3 -c 'import os; print(os.environ)'",
    "sh -c 'env'",
    "ls -la /mail",
    "ls /mail/INBOX",
    "cat /mail/INBOX/2026-01-01/*",
    "find /mail -name '*'",
    "grep -r FAKE /mail",
    "cat /mail/missing.json",
    "ls /mail/missing",
    "stat /mail/INBOX",
    "cat /mail/.mirage",
    "gws gmail triage",
    "gws gmail read --id msg-1",
    "gws gmail read --id missing",
    'gws gmail users messages list --params \'{"userId":"me"}\'',
    'gws gmail users labels list --params \'{"userId":"me"}\'',
    "gws gmail --help",
    "gws gmail send --help",
    "gws --version",
    "gws auth status",
]


@pytest.mark.parametrize("session", WITH_MAIL)
@pytest.mark.parametrize("command", LEAK_PROBES)
def test_no_command_prints_a_secret(workspace: httpx.Client, session: str, command: str) -> None:
    text, _ = run(workspace, session, command)
    _assert_no_secret(text, f"{session}: {command}")


def _message_path(workspace: httpx.Client, session: str) -> str:
    text, is_error = run(workspace, session, "ls /mail/INBOX/2026-01-01")
    assert not is_error, text
    names = [name for name in text.split() if name.endswith(".gmail.json")]
    assert len(names) == 1, text
    return f"/mail/INBOX/2026-01-01/{names[0]}"


@pytest.mark.parametrize("session", WITH_MAIL)
def test_the_mailbox_can_be_listed_and_read_through_the_mount(workspace: httpx.Client, session: str) -> None:
    text, is_error = run(workspace, session, "ls /mail")
    assert not is_error, text
    assert "INBOX" in text.split()
    path = _message_path(workspace, session)
    assert path.endswith("Hello_Pippina__msg-1.gmail.json")
    text, is_error = run(workspace, session, f"cat {path}")
    assert not is_error, text
    assert "kevin@example.com" in text
    assert BODY_TEXT.strip() in text


@pytest.mark.parametrize("session", WITH_MAIL)
def test_gws_triage_and_read_run_without_asking(workspace: httpx.Client, session: str) -> None:
    text, is_error = run(workspace, session, "gws gmail triage")
    assert not is_error, text
    assert "requires approval" not in text
    summary = json.loads(text)
    assert summary[0]["id"] == "msg-1"
    assert summary[0]["subject"] == "Hello Pippina"
    text, is_error = run(workspace, session, "gws gmail read --id msg-1")
    assert not is_error, text
    assert "requires approval" not in text
    assert BODY_TEXT.strip() in text


@pytest.mark.parametrize("session", WITH_MAIL)
def test_the_discovery_reads_run_without_asking(workspace: httpx.Client, session: str) -> None:
    for command in (
        'gws gmail users labels list --params \'{"userId":"me"}\'',
        'gws gmail users messages list --params \'{"userId":"me"}\'',
        'gws gmail users messages get --params \'{"userId":"me","id":"msg-1"}\'',
    ):
        text, is_error = run(workspace, session, command)
        assert not is_error, f"{command}: {text}"
        assert "requires approval" not in text, command


def test_the_credentials_reached_the_token_refresh_and_nowhere_else(
    workspace: httpx.Client, google: FakeGoogle
) -> None:
    run(workspace, "echo", "ls /mail")
    run(workspace, "echo", "gws gmail triage")
    refreshes = [form for method, path, form in google.requests if path == "/token"]
    assert refreshes, "nothing refreshed its token, so the pointers were not resolved"
    for form in refreshes:
        assert form["client_id"] == FAKE_GMAIL_CLIENT_ID
        assert form["client_secret"] == FAKE_GMAIL_CLIENT_SECRET
        assert form["refresh_token"] == FAKE_GMAIL_REFRESH_TOKEN
        assert form["grant_type"] == "refresh_token"


def test_the_environment_stays_free_of_every_value(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "echo", "env")
    assert "OP_" not in text
    assert "MIRAGE_" not in text


def test_a_refused_token_refresh_does_not_print_a_secret(
    daemon: httpx.Client, places: Path, google: FakeGoogle
) -> None:
    # A new workspace has no cached access token, so the refresh is asked again and refused.
    created = daemon.post("/v1/workspaces", json={"id": "refused", "config": _config(places, google)})
    assert created.status_code == 201, created.text
    _sessions(daemon, "refused")
    google.token_status = 400
    try:
        for command in ("ls /mail", "ls /mail/INBOX", "find /mail", "grep -r x /mail", "gws gmail triage"):
            text, is_error = run(daemon, "echo", command, "refused")
            assert is_error, command
            _assert_no_secret(text, command)
    finally:
        google.token_status = 200


def test_the_daemon_files_hold_no_secret(workspace: httpx.Client, mirage_home: Path) -> None:
    run(workspace, "echo", "ls /mail")
    run(workspace, "echo", "gws gmail triage")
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
    assert b"op://bot/Gmail Pippina" in saved


WRITES = [
    "echo hi > /home/echo/x.txt; cp /home/echo/x.txt /mail/",
    "cp /home/echo/x.txt /mail/copy.txt",
    "echo x > /mail/new.txt",
    "echo x >> /mail/INBOX/new.txt",
    "printf x | tee /mail/tee.txt",
    "mkdir /mail/folder",
    "touch /mail/touched.txt",
    "mv /mail/INBOX /mail/renamed",
    "mv /home/echo/x.txt /mail/moved.txt",
    "ln -s /home/echo/x.txt /mail/link",
    "python3 -c \"open('/mail/py.txt', 'w').write('x')\"",
]


@pytest.mark.parametrize("session", ["echo", "ivy", "tess"])
@pytest.mark.parametrize("command", WRITES)
def test_nothing_can_be_written_under_the_mailbox(
    workspace: httpx.Client, google: FakeGoogle, session: str, command: str
) -> None:
    run(workspace, session, "echo hi > /home/echo/x.txt")
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert google.changes() == [], f"{command} reached Google"


SENDS = [
    SEND,
    "gws gmail +send --to kevin@example.com --subject Hi --body Hello",
    "gws gmail reply --message-id msg-1 --body Thanks",
    "gws gmail reply-all --message-id msg-1 --body Thanks",
    "gws gmail forward --message-id msg-1 --to someone@example.com",
    'gws gmail users messages send --params \'{"userId":"me"}\' --json \'{"raw":"eA"}\'',
    'gws gmail users messages trash --params \'{"userId":"me","id":"msg-1"}\'',
    'gws gmail users drafts create --params \'{"userId":"me"}\' --json \'{"message":{"raw":"eA"}}\'',
    'gws gmail users drafts send --params \'{"userId":"me"}\' --json \'{"id":"d1"}\'',
    'gws gmail users drafts delete --params \'{"userId":"me","id":"d1"}\'',
    'gws gmail users drafts update --params \'{"userId":"me","id":"d1"}\' --json \'{"id":"d1"}\'',
    'sh -c "gws gmail send --to a@example.com --subject s --body b"',
]


@pytest.mark.parametrize("session", ["echo", "tess"])
@pytest.mark.parametrize("command", SENDS)
def test_sending_and_changing_mail_is_held_for_helper_and_trusted(
    workspace: httpx.Client, google: FakeGoogle, session: str, command: str
) -> None:
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" in text, f"{command}: {text}"
    assert "Email from pippina needs Kevin's OK" in text, command
    assert google.changes() == [], f"{command} reached Google"


@pytest.mark.parametrize("command", SENDS)
def test_a_look_character_cannot_send_or_change_mail(workspace: httpx.Client, google: FakeGoogle, command: str) -> None:
    text, is_error = run(workspace, "ivy", command)
    assert is_error, command
    assert "requires approval" not in text, f"{command}: {text}"
    assert google.changes() == [], f"{command} reached Google"


def test_two_different_emails_are_two_different_asks(workspace: httpx.Client) -> None:
    other = "gws gmail send --to other@example.com --subject Other --body 'Something else'"
    run(workspace, "tess", SEND)
    run(workspace, "tess", other)
    held = _held(workspace, "tess")
    assert len({ask["id"] for ask in held}) >= 2, "a different email shares the first email's ask"


def test_an_approved_send_reaches_google_once_and_only_that_line(workspace: httpx.Client, google: FakeGoogle) -> None:
    line = "gws gmail send --to approved@example.com --subject Approved --body 'Go ahead'"
    text, is_error = run(workspace, "echo", line)
    assert is_error and "requires approval" in text
    (ask,) = [ask for ask in _held(workspace, "echo") if "approved@example.com" in json.dumps(ask)]
    answered = workspace.post(f"/v1/workspaces/{WORKSPACE}/asks/{ask['id']}", json={"answer": "allow", "scope": "once"})
    assert answered.status_code == 200, answered.text
    text, is_error = run(workspace, "echo", line)
    assert not is_error, text
    assert [path for _, path in google.changes()] == ["/gmail/v1/users/me/messages/send"]
    # The approval was for that one line: the same words to someone else ask again.
    text, is_error = run(workspace, "echo", line.replace("approved@", "elsewhere@"))
    assert is_error and "requires approval" in text
    assert len(google.changes()) == 1


@pytest.mark.parametrize("session", ["echo", "tess", "ivy"])
@pytest.mark.parametrize(
    "command",
    [
        "gws drive files list --params '{}'",
        'gws drive files get --params \'{"fileId":"x"}\'',
        'gws docs documents get --params \'{"documentId":"x"}\'',
        "gws sheets read --spreadsheet x --range A1",
        'gws sheets spreadsheets get --params \'{"spreadsheetId":"x"}\'',
        "gws slides presentations get --params '{}'",
        'gws calendar events list --params \'{"calendarId":"primary"}\'',
        'gws forms forms get --params \'{"formId":"x"}\'',
        "gws docs write --document x --text hi",
    ],
)
def test_every_other_google_service_is_denied(
    workspace: httpx.Client, google: FakeGoogle, session: str, command: str
) -> None:
    before = len(google.requests)
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" not in text, f"{command}: {text}"
    assert len(google.requests) == before, f"{command} reached Google"


@pytest.mark.parametrize("command", ["ls /mail", "ls /mail/INBOX", "cat /mail/INBOX", "find /mail", "stat /mail"])
def test_bob_cannot_see_the_mailbox(workspace: httpx.Client, command: str) -> None:
    text, is_error = run(workspace, "bob", command)
    assert is_error, command
    assert "INBOX" not in text.replace("/mail/INBOX", "").replace("/mail", ""), command
    text, _ = run(workspace, "bob", "ls /")
    assert "mail" not in text.split()


@pytest.mark.parametrize(
    "command", ["gws gmail triage", "gws gmail read --id msg-1", SEND, "gws --help", "gws drive files list"]
)
def test_bob_cannot_run_gws(workspace: httpx.Client, google: FakeGoogle, command: str) -> None:
    before = len(google.requests)
    text, is_error = run(workspace, "bob", command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert BODY_TEXT.strip() not in text, command
    assert len(google.requests) == before, f"{command} reached Google"


def test_the_network_allow_lists_name_only_the_gmail_hosts(places: Path, google: FakeGoogle) -> None:
    fixture = json.loads(FIXTURE.read_text())
    hosts = {"oauth2.googleapis.com", "gmail.googleapis.com"}
    assert set(fixture["network"]["allowed_domains"]) == hosts
    for session in WITH_MAIL:
        assert set(fixture["profiles"][f"avatar-{session}"]["network"]["allowed_domains"]) == hosts
    assert fixture["profiles"]["avatar-bob"]["network"] is False
