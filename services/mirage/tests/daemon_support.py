"""Starting a real Mirage daemon for a test, and talking to it."""

import os
import socket
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import httpx

TOKEN = "test-token-not-a-secret"
WORKSPACE = "aiembodied"
HERE = Path(__file__).parent


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@contextmanager
def serving(mirage_home: Path, *, fake_vault: bool) -> Iterator[httpx.Client]:
    """A daemon on its own port, keeping its state in `mirage_home`; stopped when the block ends.

    With `fake_vault` it is fake_op_daemon.py, which resolves `op://` pointers to fake values.
    """
    port = free_port()
    env = {
        **{key: value for key, value in os.environ.items() if not key.startswith("OP_")},
        "MIRAGE_AUTH_MODE": "token",
        "MIRAGE_AUTH_TOKEN": TOKEN,
        "MIRAGE_HOME": str(mirage_home),
    }
    command = (
        [sys.executable, str(HERE / "fake_op_daemon.py"), str(port)]
        if fake_vault
        else [sys.executable, "-m", "uvicorn", "mirage.server.daemon:app", "--host", "127.0.0.1", "--port", str(port)]
    )
    process = subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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


def run(client: httpx.Client, session: str, command: str, workspace: str = WORKSPACE) -> tuple[str, bool]:
    """One shell line in a session: its output and whether it failed."""
    reply = client.post(
        f"/v1/workspaces/{workspace}/tools/shell", params={"session_id": session}, json={"command": command}
    )
    assert reply.status_code == 200, reply.text
    body = reply.json()
    return body["text"], body["is_error"]
