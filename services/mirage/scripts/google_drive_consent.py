"""One-time Google consent for the terminal's read-only Drive mount.

Run by a person, not the app: it opens Google's consent page for a read-only Drive grant, catches the
answer on the OAuth client's localhost redirect, and saves the refresh token straight into 1Password.
No secret is printed or written to disk.

    uv run --with onepassword-sdk python services/mirage/scripts/google_drive_consent.py

Needs OP_SERVICE_ACCOUNT_TOKEN (read access to the vault, from the repo's .env or the environment).
Writing the new item needs a service account that may write to the vault: OP_RW_TOKEN, or else the
token in the vault item named by --rw-item.
"""

import argparse
import asyncio
import base64
import hashlib
import http.server
import json
import os
import secrets
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

from onepassword.client import Client
from onepassword.types import ItemCategory, ItemCreateParams, ItemField, ItemFieldType

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
ABOUT_URL = "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)"
SCOPE = "https://www.googleapis.com/auth/drive.readonly"
INTEGRATION = {"integration_name": "aiembodied-drive-consent", "integration_version": "0.1"}


def env_token(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if value:
        return value
    dotenv = Path(__file__).resolve().parents[3] / ".env"
    if dotenv.exists():
        for line in dotenv.read_text(encoding="utf-8").splitlines():
            key, _, rest = line.partition("=")
            if key.strip() == name:
                return rest.strip().strip('"').strip("'")
    return ""


async def find_item(client: Client, vault: str, title: str):
    vault_id = next((v.id for v in await client.vaults.list() if v.title == vault), None)
    if vault_id is None:
        raise SystemExit(f"Vault {vault!r} is not visible to this service account.")
    matches = [i for i in await client.items.list(vault_id) if i.title == title]
    if len(matches) != 1:
        raise SystemExit(f"Expected one item titled {title!r} in {vault!r}, found {len(matches)}.")
    return vault_id, await client.items.get(vault_id, matches[0].id)


def field(item, *titles: str) -> str:
    for f in item.fields:
        if f.title in titles and f.value:
            return f.value
    raise SystemExit(f"Item {item.title!r} has no {' or '.join(titles)} field with a value.")


def catch_code(redirect_uri: str, state: str) -> str:
    target = urllib.parse.urlparse(redirect_uri)
    if target.hostname not in ("localhost", "127.0.0.1"):
        raise SystemExit(f"The client's redirect {redirect_uri} is not on localhost.")
    result: dict[str, str] = {}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - the stdlib's name
            url = urllib.parse.urlparse(self.path)
            if url.path != target.path:
                self.send_response(404)
                self.end_headers()
                return
            query = dict(urllib.parse.parse_qsl(url.query))
            ok = query.get("state") == state and "code" in query
            if ok:
                result["code"] = query["code"]
            else:
                result["error"] = query.get("error", "the answer did not match this request")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"Done. You can close this tab." if ok else b"That did not work; see the terminal.")

        def log_message(self, *args: object) -> None:
            return  # the request line carries the code

    with http.server.HTTPServer((target.hostname, target.port or 80), Handler) as server:
        while not result:
            server.handle_request()
    if "error" in result:
        raise SystemExit(f"Google answered: {result['error']}")
    return result["code"]


def post_form(url: str, data: dict[str, str]) -> dict:
    body = urllib.parse.urlencode(data).encode()
    with urllib.request.urlopen(urllib.request.Request(url, data=body)) as response:
        return json.load(response)


def drive_email(access_token: str) -> str:
    request = urllib.request.Request(ABOUT_URL, headers={"Authorization": f"Bearer {access_token}"})
    try:
        with urllib.request.urlopen(request) as response:
            return json.load(response)["user"]["emailAddress"]
    except urllib.error.HTTPError as error:
        # Google's error body names the cause (such as an API not enabled in the client's project) and holds no token.
        detail = error.read().decode("utf-8", "replace")
        raise SystemExit(f"Drive refused the new grant ({error.code}): {detail}") from None


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--vault", default="bot")
    parser.add_argument("--client-item", default="Google OAuth - Serverless Game")
    parser.add_argument("--rw-item", default="Service Account Auth Token: pippina-rw-2")
    parser.add_argument("--title", default="Google Drive Pippina")
    parser.add_argument("--account", default="pippina@littlejohn.id.au")
    args = parser.parse_args()

    read_token = env_token("OP_SERVICE_ACCOUNT_TOKEN")
    if not read_token:
        raise SystemExit("Set OP_SERVICE_ACCOUNT_TOKEN (or put it in the repo's .env).")
    reader = await Client.authenticate(auth=read_token, **INTEGRATION)
    vault_id, client_item = await find_item(reader, args.vault, args.client_item)
    client_id = field(client_item, "client_id", "client id", "username")
    client_secret = field(client_item, "client_secret", "client secret", "credential")
    redirect_uri = field(client_item, "redirect_uri", "redirect uri")

    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(16)
    url = (
        AUTH_URL
        + "?"
        + urllib.parse.urlencode(
            {
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "response_type": "code",
                "scope": SCOPE,
                "access_type": "offline",
                # Your browser may be signed in to your own account: pick or add the agent account.
                "prompt": "consent select_account",
                "login_hint": args.account,
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }
        )
    )
    print(f"Sign in as {args.account} and allow read-only Drive access.")
    print("If the wrong account is used, open this link in a private window instead:\n")
    print(url + "\n")
    webbrowser.open(url)
    code = catch_code(redirect_uri, state)

    grant = post_form(
        TOKEN_URL,
        {
            "code": code,
            "client_id": client_id,
            "client_secret": client_secret,
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
            "code_verifier": verifier,
        },
    )
    refresh_token = grant.get("refresh_token")
    if not refresh_token:
        raise SystemExit("Google gave no refresh token; remove the app's access for the account and run again.")
    if SCOPE not in grant.get("scope", "").split():
        raise SystemExit(f"Google granted {grant.get('scope')!r}, not read-only Drive.")
    email = drive_email(grant["access_token"])
    if email.lower() != args.account.lower():
        raise SystemExit(f"That grant is for {email}, not {args.account}; nothing was saved.")

    rw_token = env_token("OP_RW_TOKEN")
    if not rw_token:
        _, rw_item = await find_item(reader, args.vault, args.rw_item)
        rw_token = next(
            (f.value for f in rw_item.fields if f.value.startswith("ops_")),
            "",
        )
        if not rw_token:
            raise SystemExit(f"No ops_ token found in {args.rw_item!r}; set OP_RW_TOKEN.")
    writer = await Client.authenticate(auth=rw_token, **INTEGRATION)
    concealed = ItemFieldType.CONCEALED
    await writer.items.create(
        ItemCreateParams(
            category=ItemCategory.APICREDENTIALS,
            vault_id=vault_id,
            title=args.title,
            fields=[
                ItemField(id="client_id", title="client_id", field_type=ItemFieldType.TEXT, value=client_id),
                ItemField(id="client_secret", title="client_secret", field_type=concealed, value=client_secret),
                ItemField(id="refresh_token", title="refresh_token", field_type=concealed, value=refresh_token),
            ],
            notes=f"Read-only Google Drive grant for {email}, made for the aiembodied terminal.",
        )
    )
    print(f"Saved {args.title!r} in {args.vault!r} for {email} (read-only Drive).")


if __name__ == "__main__":
    asyncio.run(main())
