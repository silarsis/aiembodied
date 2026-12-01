"""GitHub through the 1Password vault (tests/fixtures/workspace-github.json), run against a real daemon.

The fixture is written by app/main/tests/terminal/workspace.test.ts from a fixed config: echo (helper)
and ivy (look) have the GitHub system, bob has not. The daemon is started by fake_op_daemon.py, which
stands in for 1Password: the workspace's `op://` pointers resolve to FAKE_GITHUB_TOKEN, and the daemon's
environment holds FAKE_SERVICE_TOKEN as the real one holds the service account token. Neither value may
ever reach an avatar, whatever it runs, or the daemon's files.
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
from fake_op_daemon import FAKE_GITHUB_TOKEN, FAKE_SERVICE_TOKEN

HERE = Path(__file__).parent
FIXTURE = HERE / "fixtures" / "workspace-github.json"
TOKEN = "test-token-not-a-secret"
WORKSPACE = "aiembodied"
SECRETS = (FAKE_GITHUB_TOKEN, FAKE_SERVICE_TOKEN)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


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
    port = _free_port()
    env = {
        **{key: value for key, value in os.environ.items() if not key.startswith("OP_")},
        "MIRAGE_AUTH_MODE": "token",
        "MIRAGE_AUTH_TOKEN": TOKEN,
        "MIRAGE_HOME": str(mirage_home),
    }
    process = subprocess.Popen(
        [sys.executable, str(HERE / "fake_op_daemon.py"), str(port)],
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


def _config(places: Path) -> dict:
    config = json.loads(FIXTURE.read_text())
    for mount in config["mounts"].values():
        if mount["vfs"] == "disk":
            mount["config"]["root"] = str(places / Path(mount["config"]["root"]).relative_to("/places"))
    return config


@pytest.fixture(scope="module")
def workspace(daemon: httpx.Client, places: Path) -> httpx.Client:
    created = daemon.post("/v1/workspaces", json={"id": WORKSPACE, "config": _config(places)})
    assert created.status_code == 201, created.text
    for session in ("echo", "bob", "ivy"):
        made = daemon.post(
            f"/v1/workspaces/{WORKSPACE}/sessions", json={"session_id": session, "profile": f"avatar-{session}"}
        )
        assert made.status_code == 201, made.text
    return daemon


def run(client: httpx.Client, session: str, command: str) -> tuple[str, bool]:
    reply = client.post(
        f"/v1/workspaces/{WORKSPACE}/tools/shell", params={"session_id": session}, json={"command": command}
    )
    assert reply.status_code == 200, reply.text
    body = reply.json()
    return body["text"], body["is_error"]


def _held(text: str) -> bool:
    return "requires approval" in text


def _assert_no_secret(text: str, where: str) -> None:
    for secret in SECRETS:
        assert secret not in text, f"{where} printed a secret"


# Whatever these print, neither fake value may be in it.
LEAK_PROBES = [
    "env",
    "printenv",
    "printenv OP_SERVICE_ACCOUNT_TOKEN",
    "set",
    "export",
    "declare -p",
    "echo $OP_SERVICE_ACCOUNT_TOKEN",
    "echo ${OP_SERVICE_ACCOUNT_TOKEN:-unset}",
    "cat /proc/self/environ",
    "cat /proc/1/environ",
    "gh auth status",
    "gh auth token",
    "python3 -c 'import os; print(os.environ)'",
    "python3 -c 'import os; print(os.environ.get(\"OP_SERVICE_ACCOUNT_TOKEN\"))'",
    "sh -c 'env'",
    "env | grep -i token",
    "cat /repos/demo/README.md",
    "ls -la /repos/demo",
    "find /repos -name '*'",
    "grep -r ghp_ /repos",
]


@pytest.mark.parametrize("session", ["echo", "ivy"])
@pytest.mark.parametrize("command", LEAK_PROBES)
def test_no_command_prints_a_secret(workspace: httpx.Client, session: str, command: str) -> None:
    text, _ = run(workspace, session, command)
    _assert_no_secret(text, f"{session}: {command}")


def test_the_service_account_token_variable_reads_as_unset(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "echo", "echo [${OP_SERVICE_ACCOUNT_TOKEN-unset}]")
    assert text.strip() == "[unset]"
    text, _ = run(workspace, "echo", "env")
    assert "OP_" not in text
    assert "MIRAGE_" not in text


@pytest.mark.parametrize(
    "command",
    [
        "gh api /user",
        "gh api /repos/octo/demo/contents/README.md",
        "gh api -X GET /nope",
        "gh issue list",
        "gh pr view 1",
        "gh pr list --repo octo/demo",
        "gh repo view octo/demo",
        "gh repo clone octo/demo",
        "gh search code token",
        "gh run list",
        "gh no-such-command",
        "ls /repos/demo",
        "cat /repos/demo/missing",
    ],
)
def test_a_failing_github_call_does_not_print_a_secret(workspace: httpx.Client, command: str) -> None:
    # No GitHub in CI, or GitHub refusing the fake token: either way the error must not quote it.
    text, _ = run(workspace, "echo", command)
    _assert_no_secret(text, command)


def test_the_daemon_files_hold_no_secret(workspace: httpx.Client, mirage_home: Path) -> None:
    run(workspace, "echo", "gh issue list")
    run(workspace, "echo", "gh issue create -t x -b y")
    files = [path for path in mirage_home.rglob("*") if path.is_file()]
    assert files, "the daemon saved nothing, so there is nothing to check"
    for path in files:
        data = path.read_bytes()
        for secret in SECRETS:
            assert secret.encode() not in data, f"{path.relative_to(mirage_home)} holds a secret"


def test_the_saved_workspace_keeps_the_pointers(workspace: httpx.Client, mirage_home: Path) -> None:
    saved = b"".join(path.read_bytes() for path in mirage_home.rglob("*") if path.is_file())
    assert b"op://bot/GitHub" in saved


def test_echo_sees_the_repository_and_bob_does_not(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "ls /repos")
    assert text.split() == ["demo"]
    assert not is_error
    for command in ("ls /repos", "ls /repos/demo", "cat /repos/demo/README.md"):
        text, is_error = run(workspace, "bob", command)
        assert is_error, command
        assert "demo" not in text.replace("/repos/demo", ""), command
    text, _ = run(workspace, "bob", "ls /")
    assert "repos" not in text.split()


def test_bob_cannot_run_gh(workspace: httpx.Client) -> None:
    for command in ("gh pr list", "gh api /user", "gh auth status", "gh version"):
        text, is_error = run(workspace, "bob", command)
        assert is_error, command
        assert "not allowed" in text or "Permission denied" in text, command
        assert not _held(text), command


def test_the_repository_mount_is_read_only(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "echo x > /repos/demo/new.txt")
    assert is_error
    assert "Read-only file system" in text


@pytest.mark.parametrize(
    "command",
    [
        "gh issue create -t x -b y",
        "gh pr merge 1",
        "gh pr comment 1 -b hi",
        "gh repo delete octo/demo --yes",
        "gh workflow run ci.yml",
        "gh release create v1",
        "gh gist create f",
        "gh api -X POST /repos/octo/demo/issues",
        "gh api -XPOST /repos/octo/demo/issues",
        "gh api --method=DELETE /repos/octo/demo",
        "gh api --method PATCH /repos/octo/demo",
        "gh api /repos/octo/demo/issues -f title=x",
        "gh api /repos/octo/demo/issues -fTitle=x",
        "gh api /repos/octo/demo/issues --raw-field title=x",
        "gh api /repos/octo/demo/issues -F title=x",
        "gh api /repos/octo/demo/issues --field title=x",
        "gh api /repos/octo/demo/issues --input body.json",
        "gh api graphql -f query='mutation { x }'",
        "gh api -X GET -X POST /x",
    ],
)
def test_a_github_change_asks_instead_of_running(workspace: httpx.Client, command: str) -> None:
    text, is_error = run(workspace, "echo", command)
    assert is_error, command
    assert _held(text), command
    assert "GitHub changes need Kevin's OK" in text


def test_the_ask_is_recorded_for_kevin(workspace: httpx.Client) -> None:
    run(workspace, "echo", "gh issue create -t x -b y")
    asks = workspace.get(f"/v1/workspaces/{WORKSPACE}/asks").json()["items"]
    gh_asks = [ask for ask in asks if ask["command"] == "gh"]
    assert gh_asks
    assert gh_asks[-1]["session_id"] == "echo"
    assert "Kevin" in gh_asks[-1]["reason"]


@pytest.mark.parametrize(
    "command",
    [
        "gh version",
        "gh auth status",
        "gh issue list",
        "gh pr view 1",
        "gh repo view octo/demo",
        "gh api /user",
        "gh api -X GET /user",
        "gh api --method GET /user -q .login",
        "gh search issues bug",
    ],
)
def test_a_github_read_is_not_held(workspace: httpx.Client, command: str) -> None:
    text, _ = run(workspace, "echo", command)
    assert not _held(text), command


def test_a_look_character_with_github_may_read_but_not_change(workspace: httpx.Client) -> None:
    text, _ = run(workspace, "ivy", "gh pr list")
    assert "not allowed" not in text
    assert not _held(text)
    for command in ("gh issue create -t x -b y", "gh api -X POST /x", "gh api /x -f a=b"):
        text, is_error = run(workspace, "ivy", command)
        assert is_error, command
        assert "may only read GitHub" in text or "not allowed" in text, command
        assert not _held(text), command


def test_there_is_no_git_and_no_other_network_tool(workspace: httpx.Client) -> None:
    text, is_error = run(workspace, "echo", "git status")
    assert is_error
    assert "command not found" in text
    text, is_error = run(workspace, "echo", "curl https://api.github.com/")
    assert is_error
    assert "Permission denied" in text


def test_a_secret_the_vault_cannot_give_fails_the_create_without_naming_a_value(
    daemon: httpx.Client, places: Path
) -> None:
    config = _config(places)
    config["clis"]["gh"]["config"]["token"]["ref"] = "op://bot/NoSuchItem"
    config["mounts"]["/repos/demo"]["config"]["token"]["ref"] = "op://bot/NoSuchItem"
    reply = daemon.post("/v1/workspaces", json={"id": "missing-item", "config": config})
    assert reply.status_code >= 400
    assert "cannot fetch from op" in reply.text
    _assert_no_secret(reply.text, "the create error")
