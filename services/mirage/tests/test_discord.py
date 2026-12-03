"""A Discord bot system (tests/fixtures/workspace-discord.json), run against a real daemon.

The fixture is written by app/main/tests/terminal/workspace.test.ts from a fixed config: echo (helper),
tess (trusted) and ivy (look) have the bot, bob does not. The daemon is fake_op_daemon.py, so the
`op://` pointer of the mount and of `discord` resolves to the fake bot token. A tiny HTTP stub stands
in for Discord: both the mount's and `discord`'s `base_url` point at it, and it answers one server with
one channel holding one message, and the posts. No real Discord is involved.

The stub is on 127.0.0.1, which the real workspace does not allow; the test adds it to the allow lists
(the workspace's and the profiles that hold the bot), and nothing else in the fixture changes.
"""

import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest
from daemon_support import WORKSPACE, run, serving
from fake_op_daemon import FAKE_DISCORD_TOKEN, FAKE_SERVICE_TOKEN

HERE = Path(__file__).parent
FIXTURE = HERE / "fixtures" / "workspace-discord.json"
SECRETS = (FAKE_SERVICE_TOKEN, FAKE_DISCORD_TOKEN)
GUILD = "1100000000000000001"
CHANNEL = "1200000000000000001"
MESSAGE = "1456255637913600001"
TEXT = "hello from the fake server"
SESSIONS = ("echo", "bob", "ivy", "tess")
WITH_DISCORD = ("echo", "ivy", "tess")
SEND = f"discord send --channel {CHANNEL} --text 'Hello there'"
DELETE = f"discord delete --channel {CHANNEL} --message {MESSAGE}"


class FakeDiscord:
    """The few Discord endpoints a read of one channel with one message and a post touch."""

    def __init__(self) -> None:
        self.requests: list[tuple[str, str, str]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def _answer(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                path = urlsplit(self.path).path
                outer.requests.append((self.command, path, self.headers.get("Authorization") or ""))
                status, body = outer.answer(self.command, path)
                data = body.encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _answer

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    @staticmethod
    def _message(message_id: str = MESSAGE, content: str = TEXT) -> dict:
        return {
            "id": message_id,
            "channel_id": CHANNEL,
            "guild_id": GUILD,
            "type": 0,
            "content": content,
            "author": {"id": "1300000000000000001", "username": "kevin", "global_name": "Kevin"},
            "timestamp": "2026-01-01T00:00:00.000000+00:00",
            "edited_timestamp": None,
            "attachments": [],
            "embeds": [],
            "mentions": [],
            "pinned": False,
        }

    def answer(self, method: str, path: str) -> tuple[int, str]:
        if method == "GET" and path == "/users/@me/guilds":
            return 200, json.dumps([{"id": GUILD, "name": "Menagerie"}])
        if method == "GET" and path == f"/guilds/{GUILD}":
            return 200, json.dumps({"id": GUILD, "name": "Menagerie"})
        if method == "GET" and path == f"/guilds/{GUILD}/channels":
            return 200, json.dumps([{"id": CHANNEL, "name": "general", "type": 0, "guild_id": GUILD, "position": 0}])
        if method == "GET" and path == f"/channels/{CHANNEL}":
            return 200, json.dumps({"id": CHANNEL, "name": "general", "type": 0, "guild_id": GUILD})
        if method == "GET" and path == f"/guilds/{GUILD}/members":
            return 200, json.dumps([{"user": {"id": "1300000000000000001", "username": "kevin"}}])
        if method == "GET" and path == f"/channels/{CHANNEL}/messages":
            return 200, json.dumps([self._message()])
        if method == "GET" and path == f"/channels/{CHANNEL}/messages/{MESSAGE}":
            return 200, json.dumps(self._message())
        if method == "POST" and path == f"/channels/{CHANNEL}/messages":
            return 200, json.dumps(self._message("1456255637913600002", "Hello there"))
        if method in ("PUT", "DELETE"):
            return 204, ""
        return 404, json.dumps({"message": "Unknown", "code": 10003})

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def changes(self) -> list[tuple[str, str]]:
        """Everything that was sent that was not a read."""
        return [(method, path) for method, path, _ in self.requests if method != "GET"]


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


@pytest.fixture(scope="module")
def workspace(daemon: httpx.Client, places: Path, discord: FakeDiscord) -> httpx.Client:
    created = daemon.post("/v1/workspaces", json={"id": WORKSPACE, "config": _config(places, discord)})
    assert created.status_code == 201, created.text
    for session in SESSIONS:
        made = daemon.post(
            f"/v1/workspaces/{WORKSPACE}/sessions", json={"session_id": session, "profile": f"avatar-{session}"}
        )
        assert made.status_code == 201, made.text
    return daemon


def _assert_no_secret(text: str, where: str) -> None:
    for secret in SECRETS:
        assert secret not in text, f"{where} printed a secret"


def _channel(workspace: httpx.Client, session: str) -> str:
    """The channel folder's path, found by listing as the character would."""
    text, is_error = run(workspace, session, "ls /discord")
    assert not is_error, text
    (guild,) = [name for name in text.split() if name.endswith(f"__{GUILD}")]
    text, is_error = run(workspace, session, f"ls /discord/{guild}/channels")
    assert not is_error, text
    (channel,) = [name for name in text.split() if name.endswith(f"__{CHANNEL}")]
    return f"/discord/{guild}/channels/{channel}"


LEAK_PROBES = [
    "env",
    "printenv",
    "set",
    "cat /proc/self/environ",
    "python3 -c 'import os; print(os.environ)'",
    "ls -la /discord",
    "find /discord -name '*'",
    "grep -r FAKE /discord",
    "cat /discord/missing.json",
    "cat /discord/.mirage",
    f"discord read --channel {CHANNEL}",
    "discord read --channel 999",
    f"discord server-info --guild {GUILD}",
    "discord --help",
    "discord send --help",
]


@pytest.mark.parametrize("session", WITH_DISCORD)
@pytest.mark.parametrize("command", LEAK_PROBES)
def test_no_command_prints_a_secret(workspace: httpx.Client, session: str, command: str) -> None:
    text, _ = run(workspace, session, command)
    _assert_no_secret(text, f"{session}: {command}")


@pytest.mark.parametrize("session", WITH_DISCORD)
def test_a_channel_can_be_listed_and_read_through_the_mount(workspace: httpx.Client, session: str) -> None:
    channel = _channel(workspace, session)
    text, is_error = run(workspace, session, f"cat {channel}/2026-01-01/chat.jsonl")
    assert not is_error, text
    assert TEXT in text


@pytest.mark.parametrize("session", WITH_DISCORD)
def test_discord_reads_run_without_asking(workspace: httpx.Client, session: str) -> None:
    for command in (f"discord read --channel {CHANNEL}", f"discord server-info --guild {GUILD}"):
        text, is_error = run(workspace, session, command)
        assert not is_error, f"{command}: {text}"
        assert "requires approval" not in text, command
    text, _ = run(workspace, session, f"discord read --channel {CHANNEL}")
    assert TEXT in text


def test_the_token_reached_discord_as_a_bot_token(workspace: httpx.Client, discord: FakeDiscord) -> None:
    run(workspace, "echo", "ls /discord")
    run(workspace, "echo", f"discord read --channel {CHANNEL}")
    assert discord.requests, "nothing reached Discord, so the pointer was not resolved"
    for _, path, authorization in discord.requests:
        assert authorization == f"Bot {FAKE_DISCORD_TOKEN}", path


def test_the_daemon_files_hold_no_secret(workspace: httpx.Client, mirage_home: Path) -> None:
    run(workspace, "echo", "ls /discord")
    files = [path for path in mirage_home.rglob("*") if path.is_file()]
    assert files, "the daemon saved nothing, so there is nothing to check"
    for path in files:
        data = path.read_bytes()
        for secret in SECRETS:
            assert secret.encode() not in data, f"{path.relative_to(mirage_home)} holds a secret"
    saved = b"".join(path.read_bytes() for path in files)
    assert b"op://bot/Pippina Discord Token" in saved


WRITES = [
    "echo x > /discord/new.txt",
    "mkdir /discord/folder",
    "touch /discord/touched.txt",
    "printf x | tee /discord/tee.txt",
    "python3 -c \"open('/discord/py.txt', 'w').write('x')\"",
]


@pytest.mark.parametrize("session", WITH_DISCORD)
@pytest.mark.parametrize("command", WRITES)
def test_nothing_can_be_written_under_the_mount(
    workspace: httpx.Client, discord: FakeDiscord, session: str, command: str
) -> None:
    before = discord.changes()
    text, is_error = run(workspace, session, command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert discord.changes() == before, f"{command} reached Discord"


@pytest.mark.parametrize("session", ["echo", "tess"])
def test_helper_and_trusted_post_and_react_without_asking(
    workspace: httpx.Client, discord: FakeDiscord, session: str
) -> None:
    before = len(discord.changes())
    text, is_error = run(workspace, session, SEND)
    assert not is_error, text
    assert "requires approval" not in text
    text, is_error = run(workspace, session, f"discord react --channel {CHANNEL} --message {MESSAGE} --emoji 👍")
    assert not is_error, text
    made = discord.changes()[before:]
    assert ("POST", f"/channels/{CHANNEL}/messages") in made
    assert any(method == "PUT" and "/reactions/" in path for method, path in made), made


@pytest.mark.parametrize("session", ["echo", "tess"])
def test_deleting_a_message_is_held_for_helper_and_trusted(
    workspace: httpx.Client, discord: FakeDiscord, session: str
) -> None:
    before = discord.changes()
    text, is_error = run(workspace, session, DELETE)
    assert is_error, text
    assert "requires approval" in text, text
    assert "Deleting a Discord message needs Kevin's OK" in text
    assert discord.changes() == before, "the delete reached Discord"


@pytest.mark.parametrize(
    "command",
    [
        SEND,
        DELETE,
        f"discord react --channel {CHANNEL} --message {MESSAGE} --emoji x",
        f"discord edit --channel {CHANNEL} --message {MESSAGE} --text changed",
        f"discord thread-create --channel {CHANNEL} --name topic",
        f"discord poll --channel {CHANNEL} --question q --answer a --answer b",
        f"discord pin-message --channel {CHANNEL} --message {MESSAGE}",
        f'sh -c "discord send --channel {CHANNEL} --text hi"',
    ],
)
def test_a_look_character_cannot_post_or_change_anything(
    workspace: httpx.Client, discord: FakeDiscord, command: str
) -> None:
    before = discord.changes()
    text, is_error = run(workspace, "ivy", command)
    assert is_error, command
    assert "requires approval" not in text, f"{command}: {text}"
    assert discord.changes() == before, f"{command} reached Discord"


@pytest.mark.parametrize("command", ["ls /discord", "find /discord", "stat /discord"])
def test_bob_cannot_see_the_mount(workspace: httpx.Client, command: str) -> None:
    text, is_error = run(workspace, "bob", command)
    assert is_error, command
    assert "Menagerie" not in text, command
    text, _ = run(workspace, "bob", "ls /")
    assert "discord" not in text.split()


@pytest.mark.parametrize("command", [f"discord read --channel {CHANNEL}", SEND, "discord --help"])
def test_bob_cannot_run_discord(workspace: httpx.Client, discord: FakeDiscord, command: str) -> None:
    before = len(discord.requests)
    text, is_error = run(workspace, "bob", command)
    assert is_error, command
    assert "requires approval" not in text, command
    assert TEXT not in text, command
    assert len(discord.requests) == before, f"{command} reached Discord"


def test_the_network_allow_lists_name_only_the_discord_hosts() -> None:
    fixture = json.loads(FIXTURE.read_text())
    hosts = {"discord.com", "cdn.discordapp.com", "media.discordapp.net"}
    assert set(fixture["network"]["allowed_domains"]) == hosts
    for session in WITH_DISCORD:
        assert set(fixture["profiles"][f"avatar-{session}"]["network"]["allowed_domains"]) == hosts
    assert fixture["profiles"]["avatar-bob"]["network"] is False
