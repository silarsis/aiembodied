"""The Mirage daemon with the 1Password client replaced by a stub, for tests.

`mirage.secrets.onepassword.onepassword_client` is module-level so that a test can replace it. This
launcher does that before serving, so a workspace whose config points at `op://` is resolved to the
known fake values below without any 1Password account. It also puts a fake service account token in
the daemon's environment, which is what the real daemon has and what no avatar command may print.

Usage: python fake_op_daemon.py <port>
"""

import os
import sys
from types import SimpleNamespace
from typing import Any

import uvicorn
from mirage.secrets import onepassword

FAKE_GITHUB_TOKEN = "ghp_FAKEtoken0123456789abcdefFAKE"
FAKE_SERVICE_TOKEN = "ops_FAKEservice0123456789"
FAKE_DRIVE_CLIENT_ID = "1234567890-FAKEclientid.apps.googleusercontent.com"
FAKE_DRIVE_CLIENT_SECRET = "GOCSPX-FAKEclientsecret0123456789"
FAKE_DRIVE_REFRESH_TOKEN = "1//0gFAKErefreshtoken0123456789-FAKE"
FAKE_GMAIL_CLIENT_ID = "9876543210-FAKEmailclientid.apps.googleusercontent.com"
FAKE_GMAIL_CLIENT_SECRET = "GOCSPX-FAKEmailsecret9876543210"
FAKE_GMAIL_REFRESH_TOKEN = "1//0gFAKEmailrefreshtoken9876543210-FAKE"
FAKE_DISCORD_TOKEN = "MTAwMDAwMDAwMDAwMDAwMDAw.FAKEtk.FAKEdiscordtoken0123456789abcdefg"
VAULT = "bot"
ITEMS = {
    "GitHub": {"credential": FAKE_GITHUB_TOKEN},
    "Google Drive Pippina": {
        "client_id": FAKE_DRIVE_CLIENT_ID,
        "client_secret": FAKE_DRIVE_CLIENT_SECRET,
        "refresh_token": FAKE_DRIVE_REFRESH_TOKEN,
    },
    "Gmail Pippina": {
        "client_id": FAKE_GMAIL_CLIENT_ID,
        "client_secret": FAKE_GMAIL_CLIENT_SECRET,
        "refresh_token": FAKE_GMAIL_REFRESH_TOKEN,
    },
    "Pippina Discord Token": {"credential": FAKE_DISCORD_TOKEN},
}


class _Secrets:
    async def resolve(self, ref: str) -> str:
        return FAKE_GITHUB_TOKEN


class _Vaults:
    async def list(self) -> list[Any]:
        return [SimpleNamespace(id="vault-id", title=VAULT)]


class _Items:
    async def list(self, vault_id: str) -> list[Any]:
        return [SimpleNamespace(id=f"id-{title}", title=title) for title in ITEMS]

    async def get(self, vault_id: str, item_id: str) -> Any:
        fields = ITEMS[item_id.removeprefix("id-")]
        return SimpleNamespace(
            fields=[SimpleNamespace(title=title, value=value) for title, value in fields.items()], notes=""
        )


async def _fake_client(config: Any) -> Any:
    return SimpleNamespace(secrets=_Secrets(), vaults=_Vaults(), items=_Items())


def main() -> None:
    os.environ["OP_SERVICE_ACCOUNT_TOKEN"] = FAKE_SERVICE_TOKEN
    onepassword.onepassword_client = _fake_client
    uvicorn.run("mirage.server.daemon:app", host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")


if __name__ == "__main__":
    main()
