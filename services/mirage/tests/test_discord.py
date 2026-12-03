"""Pippina's Discord system (tests/fixtures/workspace-discord.json), run against a real daemon.

The fixture is written by app/main/tests/terminal/workspace.test.ts from a fixed config: echo (helper),
tess (trusted) and ivy (look) have Discord, bob does not. The daemon is fake_op_daemon.py, so the one
`op://` pointer of the mount and of `discord` resolves to the fake bot token. A tiny HTTP stub stands in
for Discord: the `base_url` of the mount and of `discord` point at it, and it answers a guild list, a
guild with one channel, that channel's messages, members, pins and the posting endpoints. No real
server is involved.

The stub is on 127.0.0.1, which the real workspace does not allow; the test adds it to the allow lists
(the workspace's and the profiles that hold Discord), and nothing else in the fixture changes.
"""

import json
import threading
from collections.abc import Iterator
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

import httpx
import pytest
from daemon_support import WORKSPACE, run, serving
from fake_op_daemon import FAKE_DISCORD_TOKEN, FAKE_SERVICE_TOKEN

HERE = Path(__file__).parent
FIXTURE = HERE / "fixtures" / "workspace-discord.json"
SECRETS = (FAKE_SERVICE_TOKEN, FAKE_DISCORD_TOKEN)
SESSIONS = ("echo", "bob", "ivy", "tess")
WITH_DISCORD = ("echo", "ivy", "tess")
DISCORD_EPOCH = 1420070400000
GUILD = "111111111111111111"
CHANNEL = "222222222222222222"
BODY_TEXT = "hello from the fake server"


def _snowflake(year: int, month: int, day: int, hour: int) -> str:
    millis = int(datetime(year, month, day, hour, tzinfo=timezone.utc).timestamp() * 1000)
    return str((millis - DISCORD_EPOCH) << 22)


MESSAGE_ID = _snowflake(2026, 1, 1, 10)
LAST_ID = _snowflake(2026, 1, 1, 12)
MESSAGES = [
    {
        "id": MESSAGE_ID,
        "channel_id": CHANNEL,
        "content": BODY_TEXT,
        "author": {"id": "333", "username": "kevin"},
        "timestamp": "2026-01-01T10:00:00+00:00",
        "attachments": [],
    },
    {
        "id": LAST_ID,
        "channel_id": CHANNEL,
        "content": "second message",
        "author": {"id": "444", "username": "pippina-bot"},
        "timestamp": "2026-01-01T12:00:00+00:00",
        "attachments": [],
        "reactions": [{"count": 1, "emoji": {"name": "👍"}}],
    },
]
SEND = f"discord send --channel {CHANNEL} --text 'Hello there'"
READ = f"discord read --channel {CHANNEL}"


class FakeDiscord:
    """The few Discord endpoints a read of one server with one channel touches, and the posting ones."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, str], str | None, dict]] = []
        self.status = 200
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def _answer(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length)
                try:
                    body = json.loads(raw) if raw else {}
                except ValueError:
                    body = {}
                split = urlsplit(self.path)
                query = dict(parse_qsl(split.query))
                outer.requests.append((self.command, split.path, query, self.headers.get("Authorization"), body))
                status, payload = outer.answer(self.command, split.path, query)
                data = json.dumps(payload).encode() if payload is not None else b""
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _answer

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def answer(self, method: str, path: str, query: dict[str, str]) -> tuple[int, object]:
        if self.status != 200:
            return self.status, {"message": "Missing Access", "code": 50001}
        if method == "GET":
            if path == "/users/@me/guilds":
                return 200, [{"id": GUILD, "name": "urbanmenagerie"}] if query.get("after") == "0" else []
            if path == f"/guilds/{GUILD}":
                return 200, {"id": GUILD, "name": "urbanmenagerie", "approximate_member_count": 2}
            if path == f"/guilds/{GUILD}/channels":
                return 200, [{"id": CHANNEL, "name": "general", "type": 0, "last_message_id": LAST_ID}]
            if path == f"/guilds/{GUILD}/members":
                return 200, [{"user": {"id": "333", "username": "kevin"}}] if query.get("after") == "0" else []
            if path == f"/guilds/{GUILD}/members/search":
                return 200, [{"user": {"id": "333", "username": "kevin"}}]
            if path == f"/guilds/{GUILD}/messages/search":
                found = [[m] for m in MESSAGES if query.get("content", "") in m["content"]]
                return 200, {"messages": found if query.get("offset", "0") == "0" else [], "total_results": len(found)}
            if path == f"/channels/{CHANNEL}/messages":
                after = int(query.get("after", "0"))
                newest_first = sorted((m for m in MESSAGES if int(m["id"]) > after), key=lambda m: -int(m["id"]))
                return 200, newest_first[: int(query.get("limit", "50"))]
            if path == f"/channels/{CHANNEL}/messages/pins":
                return 200, {
                    "items": [{"pinned_at": "2026-01-01T11:00:00+00:00", "message": MESSAGES[0]}],
                    "has_more": False,
                }
            if path == f"/channels/{CHANNEL}/messages/{LAST_ID}":
                return 200, MESSAGES[1]
            return 404, {"message": "Unknown Channel", "code": 10003}
        if method == "POST":
            return 200, {"id": "999", "channel_id": CHANNEL, "content": "posted"}
        return 204, None

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def changes(self) -> list[tuple[str, str]]:
        """Everything that was sent that was not a read."""
        return [(method, path) for method, path, *_ in self.requests if method != "GET"]


@pytest.fixture(scope="module")
def discord() -> Iterator[FakeDiscord]:
    stub = FakeDiscord()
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


def _config(places: Path, discord: FakeDiscord) -> dict:
    config = json.loads(FIXTURE.read_text())
    for mount in config["mounts"].values():
        if mount["vfs"] == "disk":
            mount["config"]["root"] = str(places / Path(mount["config"]["root"]).relative_to("/places"))
    config["mounts"]["/discord"]["config"]["base_url"] = discord.base
    config["clis"]["discord"]["config"]["base_url"] = discord.base
    config["network"]["allowed_domains"].append("127.0.0.1")
    for session in WITH_DISCORD:
        config["profiles"][f"avatar-{session}"]["network"]["allowed_domains"].append("127.0.0.1")
    return config


def _sessions(daemon: httpx.Client, workspace: str) -> None:
    for session in SESSIONS:
        made = daemon.post(
            f"/v1/workspaces/{workspace}/sessions", json={"session_id": session, "profile": f"avatar-{session}"}
        )
        assert made.status_code == 201, made.text


@pytest.fixture(scope="module")
def workspace(daemon: httpx.Client, places: Path, discord: FakeDiscord) -> httpx.Client:
    created = daemon.post("/v1/workspaces", json={"id": WORKSPACE, "config": _config(places, discord)})
    assert created.status_code == 201, created.text
    _sessions(daemon, WORKSPACE)
    return daemon


def _assert_no_secret(text: str, where: str) -> None:
    for secret in SECRETS:
        assert secret not in text, f"{where} printed a secret"


def _held(workspace: httpx.Client, session: str) -> list[dict]:
    asks = workspace.get(f"/v1/workspaces/{WORKSPACE}/asks").json()["items"]
    return [ask for ask in asks if ask["session_id"] == session and ask["command"] == "discord"]


GUILD_DIR = f"/discord/urbanmenagerie__{GUILD}"
CHANNEL_DIR = f"{GUILD_DIR}/channels/general__{CHANNEL}"

LEAK_PROBES = [
    "env",
    "printenv",
    "set",
    "export",
    "declare -p",
    "cat /proc/self/environ",
    "python3 -c 'import os; print(os.environ)'",
    "sh -c 'env'",
    "ls -la /discord",
    f"ls {GUILD_DIR}",
    f"ls {CHANNEL_DIR}",
    f"cat {CHANNEL_DIR}/2026-01-01/chat.jsonl",
    "find /discord -name '*'",
    "grep -r FAKE /discord",
    "cat /discord/missing.json",
    "ls /discord/missing",
    "stat /discord",
    "cat /discord/.mirage",
    READ,
    f"discord read --channel {CHANNEL} --limit 1",
    "discord read --channel 1",
    f"discord members --guild {GUILD}",
    f"discord server-info --guild {GUILD}",
    f"discord list-pins --channel {CHANNEL}",
    f"discord search --guild {GUILD} --query hello",
    f"discord reactions --channel {CHANNEL} --message {LAST_ID}",
    "discord --help",
    "discord send --help",
    "discord --version",
    "discord auth status",
]


@pytest.mark.parametrize("session", WITH_DISCORD)
@pytest.mark.parametrize("command", LEAK_PROBES)
def test_no_command_prints_a_secret(workspace: httpx.Client, session: str, command: str) -> None:
    text, _ = run(workspace, session, command)
    _assert_no_secret(text, f"{session}: {command}")


@pytest.mark.parametrize("session", WITH_DISCORD)
def test_a_channel_can_be_listed_and_read_through_the_mount(workspace: httpx.Client, session: str) -> None:
    text, is_error = run(workspace, session, "ls /discord")
    assert not is_error, text
    assert f"urbanmenagerie__{GUILD}" in text.split()
    text, is_error = run(workspace, session, f"ls {GUILD_DIR}/channels")
    assert not is_error, text
    assert f"general__{CHANNEL}" in text.split()
    text, is_error = run(workspace, session, f"cat {CHANNEL_DIR}/2026-01-01/chat.jsonl")
    assert not is_error, text
    assert BODY_TEXT in text
    assert "second message" in text


@pytest.mark.parametrize("session", WITH_DISCORD)
def test_discord_read_and_the_other_reads_run_without_asking(workspace: httpx.Client, session: str) -> None:
    text, is_error = run(workspace, session, READ)
    assert not is_error, text
    assert "requires approval" not in text
    assert BODY_TEXT in text
    for command in (
        f"discord members --guild {GUILD}",
        f"discord members --guild {GUILD} --query kev",
        f"discord server-info --guild {GUILD}",
        f"discord list-pins --channel {CHANNEL}",
        f"discord search --guild {GUILD} --query hello",
        f"discord reactions --channel {CHANNEL} --message {LAST_ID}",
    ):
        text, is_error = run(workspace, session, command)
        assert not is_error, f"{command}: {text}"
        assert "requires approval" not in text, command


def test_the_token_reached_the_stub_as_a_bot_authorization_and_nowhere_else(
    workspace: httpx.Client, discord: FakeDiscord
) -> None:
    run(workspace, "echo", "ls /discord")
    run(workspace, "echo", READ)
    authorized = [auth for _, _, _, auth, _ in discord.requests]
    assert authorized, "nothing reached Discord, so the pointer was not resolved"
    assert set(authorized) == {f"Bot {FAKE_DISCORD_TOKEN}"}


def test_the_environment_stays_free_of_every_value(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "echo", "env")
    assert "OP_" not in text
    assert "MIRAGE_" not in text


def test_a_refused_request_does_not_print_a_secret(daemon: httpx.Client, places: Path, discord: FakeDiscord) -> None:
    created = daemon.post("/v1/workspaces", json={"id": "refused", "config": _config(places, discord)})
    assert created.status_code == 201, created.text
    _sessions(daemon, "refused")
    discord.status = 401
    try:
        for command in ("ls /discord", f"ls {GUILD_DIR}", "find /discord", "grep -r x /discord", READ):
            text, is_error = run(daemon, "echo", command, "refused")
            assert is_error, command
            _assert_no_secret(text, command)
    finally:
        discord.status = 200


def test_the_daemon_files_hold_no_secret(workspace: httpx.Client, mirage_home: Path) -> None:
    run(workspace, "echo", "ls /discord")
    run(workspace, "echo", READ)
    files = [path for path in mirage_home.rglob("*") if path.is_file()]
    assert files, "the daemon saved nothing, so there is nothing to check"
    for path in files:
        data = path.read_bytes()
        for secret in SECRETS:
            assert secret.encode() not in data, f"{path.relative_to(mirage_home)} holds a secret"


def test_the_saved_workspace_keeps_the_pointer(workspace: httpx.Client, mirage_home: Path) -> None:
    saved = b"".join(path.read_bytes() for path in mirage_home.rglob("*") if path.is_file())
    assert b"op://bot/Pippina Discord Token" in saved


WRITES = [
    "echo hi > /home/echo/x.txt; cp /home/echo/x.txt /discord/",
    "cp /home/echo/x.txt /discord/copy.txt",
    "echo x > /discord/new.txt",
    f"echo x >> {CHANNEL_DIR}/2026-01-01/chat.jsonl",
    "printf x | tee /discord/tee.txt",
    "mkdir /discord/folder",
    "touch /discord/touched.txt",
    f"mv {GUILD_DIR} /discord/renamed",
    "mv /home/echo/x.txt /discord/moved.txt",
    "ln -s /home/echo/x.txt /discord/link",
    "python3 -c \"open('/discord/py.txt', 'w').write('x')\"",
]


@pytest.mark.parametrize("session", ["echo", "ivy", "tess"])
@pytest.mark.parametrize("command", WRITES)
def test_nothing_can_be_written_under_the_mount(
    workspace: httpx.Client, discord: FakeDiscord, session: str, command: str
) -> None:
    run(workspace, session, "echo hi > /home/echo/x.txt")
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert discord.changes() == [], f"{command} reached Discord"


FREE_WRITES = [
    (SEND, "POST", f"/channels/{CHANNEL}/messages"),
    (
        f"discord send --channel {CHANNEL} --text Thanks --reply-to {MESSAGE_ID}",
        "POST",
        f"/channels/{CHANNEL}/messages",
    ),
    (f"discord react --channel {CHANNEL} --message {MESSAGE_ID} --emoji 👍", "PUT", None),
    (f"discord thread-create --channel {CHANNEL} --name Plans --message {MESSAGE_ID}", "POST", None),
    (f"discord thread-create --channel {CHANNEL} --name Standalone", "POST", f"/channels/{CHANNEL}/threads"),
    (
        f"discord poll --channel {CHANNEL} --question Dinner? --answer Pizza --answer Soup",
        "POST",
        f"/channels/{CHANNEL}/messages",
    ),
]


@pytest.mark.parametrize("session", ["echo", "tess"])
@pytest.mark.parametrize(("command", "method", "path"), FREE_WRITES)
def test_posting_and_reacting_run_without_asking_for_helper_and_trusted(
    workspace: httpx.Client, discord: FakeDiscord, session: str, command: str, method: str, path: str | None
) -> None:
    before = len(discord.changes())
    text, is_error = run(workspace, session, command)
    assert not is_error, f"{command}: {text}"
    assert "requires approval" not in text, command
    changes = discord.changes()[before:]
    assert len(changes) == 1, f"{command} sent {changes}"
    assert changes[0][0] == method
    if path is not None:
        assert changes[0][1] == path


def test_a_sent_message_carries_the_text(workspace: httpx.Client, discord: FakeDiscord) -> None:
    run(workspace, "echo", f"discord send --channel {CHANNEL} --text 'A distinctive line'")
    sent = [body for method, _, _, _, body in discord.requests if method == "POST"]
    assert sent[-1]["content"] == "A distinctive line"


CHANGES = [
    f"discord edit --channel {CHANNEL} --message {MESSAGE_ID} --text 'New words'",
    f"discord delete --channel {CHANNEL} --message {MESSAGE_ID}",
    f"discord pin-message --channel {CHANNEL} --message {MESSAGE_ID}",
    f"discord unpin-message --channel {CHANNEL} --message {MESSAGE_ID}",
    f'sh -c "discord delete --channel {CHANNEL} --message {MESSAGE_ID}"',
    f"echo x | discord delete --channel {CHANNEL} --message {MESSAGE_ID}",
]


@pytest.mark.parametrize("session", ["echo", "tess"])
@pytest.mark.parametrize("command", CHANGES)
def test_editing_deleting_and_pinning_are_held_for_helper_and_trusted(
    workspace: httpx.Client, discord: FakeDiscord, session: str, command: str
) -> None:
    before = len(discord.changes())
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" in text, f"{command}: {text}"
    assert "Editing or deleting a Discord message needs Kevin's OK" in text, command
    assert len(discord.changes()) == before, f"{command} reached Discord"


@pytest.mark.parametrize("command", [SEND, *(c for c, _, _ in FREE_WRITES), *CHANGES])
def test_a_look_character_cannot_post_react_or_change_anything(
    workspace: httpx.Client, discord: FakeDiscord, command: str
) -> None:
    before = len(discord.changes())
    text, is_error = run(workspace, "ivy", command)
    assert is_error, command
    assert "requires approval" not in text, f"{command}: {text}"
    assert len(discord.changes()) == before, f"{command} reached Discord"


def test_a_look_character_can_still_read(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "ivy", READ)
    assert not is_error, text
    assert BODY_TEXT in text


def test_an_approved_delete_reaches_discord_once_and_only_that_line(
    workspace: httpx.Client, discord: FakeDiscord
) -> None:
    line = f"discord delete --channel {CHANNEL} --message {LAST_ID}"
    before = len(discord.changes())
    text, is_error = run(workspace, "echo", line)
    assert is_error and "requires approval" in text
    (ask,) = [ask for ask in _held(workspace, "echo") if LAST_ID in json.dumps(ask) and "delete" in json.dumps(ask)]
    answered = workspace.post(f"/v1/workspaces/{WORKSPACE}/asks/{ask['id']}", json={"answer": "allow", "scope": "once"})
    assert answered.status_code == 200, answered.text
    text, is_error = run(workspace, "echo", line)
    assert not is_error, text
    assert discord.changes()[before:] == [("DELETE", f"/channels/{CHANNEL}/messages/{LAST_ID}")]
    # The approval was for that one message: the same words about another ask again.
    text, is_error = run(workspace, "echo", line.replace(LAST_ID, MESSAGE_ID))
    assert is_error and "requires approval" in text
    assert len(discord.changes()) == before + 1


@pytest.mark.parametrize(
    "command", ["ls /discord", f"ls {GUILD_DIR}", f"cat {CHANNEL_DIR}", "find /discord", "stat /discord"]
)
def test_bob_cannot_see_the_mount(workspace: httpx.Client, command: str) -> None:
    text, is_error = run(workspace, "bob", command)
    assert is_error, command
    assert "urbanmenagerie" not in text.replace(GUILD_DIR, ""), command
    text, _ = run(workspace, "bob", "ls /")
    assert "discord" not in text.split()


@pytest.mark.parametrize(
    "command",
    [
        READ,
        SEND,
        f"discord members --guild {GUILD}",
        "discord --help",
        f"discord delete --channel {CHANNEL} --message 1",
    ],
)
def test_bob_cannot_run_discord(workspace: httpx.Client, discord: FakeDiscord, command: str) -> None:
    before = len(discord.requests)
    text, is_error = run(workspace, "bob", command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert BODY_TEXT not in text, command
    assert len(discord.requests) == before, f"{command} reached Discord"


def test_the_network_allow_lists_name_only_the_discord_hosts() -> None:
    fixture = json.loads(FIXTURE.read_text())
    hosts = {"discord.com", "cdn.discordapp.com", "media.discordapp.net"}
    assert set(fixture["network"]["allowed_domains"]) == hosts
    for session in WITH_DISCORD:
        assert set(fixture["profiles"][f"avatar-{session}"]["network"]["allowed_domains"]) == hosts
    assert fixture["profiles"]["avatar-bob"]["network"] is False
