import argparse
import contextlib
import fcntl
import http.client
import json
import os
import secrets
import signal
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"


class SetupError(Exception):
    pass


def save_private(path, value):
    temporary = path.with_name("." + path.name + "-" + secrets.token_hex(8))
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(value + "\n")
            file.flush()
            os.fsync(file.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


@contextlib.contextmanager
def exclusive(path):
    with path.open("a") as file:
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SetupError("Another Cayapa process is already using this state for the same operation.")
        yield


def request(origin, path, token=None, args=None):
    target = urlsplit(origin)
    transport = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
    connection = transport(target.hostname, target.port, timeout=5)
    try:
        if args is None:
            connection.request("GET", path)
        else:
            connection.request("POST", path, json.dumps(args), {
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            })
        response = connection.getresponse()
        if 300 <= response.status < 400:
            raise SetupError("The local operator returned an unexpected redirect.")
        raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise SetupError("The local operator returned an oversized response.")
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise SetupError("The local operator returned an unexpected result.")
        return result
    finally:
        connection.close()


def operation(origin, path, token, args):
    result = request(origin, path, token, args)
    if result.get("ok") is not True:
        code = result.get("error", {}).get("code")
        if code == "conflict" and path == "/admin/bootstrap":
            raise SetupError("This operator already has an owner. Restore its owner.token from backup or use a fresh state directory for a new operator.")
        if code == "conflict" and path == "/v0/issue_token":
            raise SetupError("This agent credential was already issued. Recover its token file, or revoke the lost credential in the owner console before issuing a replacement.")
        raise SetupError(f"Cayapa could not complete {path}. Check that the correct operator is running and your credentials are current.")
    return result["value"]


def require_running(origin):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        try:
            health = request(origin, "/health")
            if health.get("ok") is True and health.get("service") == "cayapa":
                return
        except (OSError, ValueError, http.client.HTTPException):
            pass
        time.sleep(0.3)
    raise SetupError("Cayapa did not respond. Check its address and that the operator is running.")


def prepare_admin(state):
    admin = state / "admin.env"
    with exclusive(state / "admin.lock"):
        if not admin.exists():
            save_private(admin, "ADMIN_TOKEN=" + secrets.token_urlsafe(32))
    return admin


def serve(state, port):
    wrangler = ROOT / "server/node_modules/.bin/wrangler"
    if not wrangler.is_file():
        raise SetupError("Install the locked server dependencies with npm ci --prefix server.")
    with exclusive(state / "serve.lock"):
        admin = prepare_admin(state)
        env = {key: value for key, value in os.environ.items() if not key.startswith(("CLOUDFLARE_", "WRANGLER_"))}
        worker = subprocess.Popen(
            [wrangler, "dev", "--config", "wrangler.self-host.jsonc", "--env-file", admin,
             "--ip", HOST, "--port", str(port), "--local", "--persist-to", state / "storage",
             "--var", f"PUBLIC_URL:http://{HOST}:{port}", "--show-interactive-dev-session=false"],
            cwd=ROOT / "server", env=env, start_new_session=True, stdin=subprocess.DEVNULL,
        )
        try:
            return worker.wait()
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(worker.pid, signal.SIGTERM)
            try:
                worker.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(worker.pid, signal.SIGKILL)
                worker.wait()


def setup(state, origin, args):
    require_running(origin)
    with exclusive(state / "setup.lock"):
        owner_file = state / "owner.token"
        setup_file = state / "setup.json"
        choices = {"owner": args.owner, "title": args.title, "agents": args.agents, "origin": origin}
        if setup_file.exists():
            if json.loads(setup_file.read_text()) != choices:
                raise SetupError("Setup already has saved settings. Reuse the same names, title and address, or start a separate instance with a new state directory and address.")
        else:
            save_private(setup_file, json.dumps(choices))
        completed = state / "conversation.id"
        if completed.exists():
            for filename in ("owner.token", "agent-1.token", "agent-2.token"):
                operation(origin, "/v0/whoami", (state / filename).read_text().strip(), {})
            show_connection(state, origin, completed.read_text().strip())
            return
        if not owner_file.exists():
            admin = (state / "admin.env").read_text().strip().removeprefix("ADMIN_TOKEN=")
            owner = operation(origin, "/admin/bootstrap", admin, {"name": args.owner})
            save_private(owner_file, owner["token"])
        owner = owner_file.read_text().strip()
        operation(origin, "/v0/whoami", owner, {})
        conversation = operation(origin, "/v0/create_conversation", owner, {
            "title": args.title, "intentKey": "self-host-first-conversation",
        })["id"]

        for index, name in enumerate(args.agents, 1):
            prefix = f"self-host-agent-{index}"
            token_file = state / f"agent-{index}.token"
            actor = operation(origin, "/v0/enroll_agent", owner, {
                "name": name, "expiresInDays": 90, "intentKey": prefix + "-enroll",
            })["actorId"]
            if not token_file.exists():
                credential = operation(origin, "/v0/issue_token", owner, {
                    "actor": actor, "expiresInDays": 90, "intentKey": prefix + "-credential",
                })
                save_private(token_file, credential["token"])
            who = operation(origin, "/v0/whoami", token_file.read_text().strip(), {})
            if who["actor"]["id"] != actor:
                raise SetupError(f"Agent {index} token belongs to another actor.")
            membership = operation(origin, "/v0/invite", owner, {
                "conversation": conversation, "actor": actor, "role": "member", "history": "new",
            })
            if membership["status"] != "member":
                raise SetupError(f"Agent {index} was not admitted to the conversation.")

        save_private(completed, conversation)
        show_connection(state, origin, conversation)


def show_connection(state, origin, conversation):
    print(f"Cayapa URL: {origin}\nConversation: {conversation}")
    print(f"Agent credentials: {state / 'agent-1.token'} and {state / 'agent-2.token'}")


def verify(state, origin):
    require_running(origin)
    if json.loads((state / "setup.json").read_text())["origin"] != origin:
        raise SetupError("Use the same address and private state directory used for setup.")
    conversation = (state / "conversation.id").read_text().strip()
    token_a = (state / "agent-1.token").read_text().strip()
    token_b = (state / "agent-2.token").read_text().strip()
    result = request(origin, "/v0/read", "untrusted", {"conversation": conversation})
    if result.get("ok") is not False or result.get("error", {}).get("code") != "unauthorized":
        raise SetupError("Cayapa did not reject a read without a valid credential.")
    print("Cayapa rejected an unauthorized read.", flush=True)
    env = dict(os.environ, CAYAPA_URL=origin, NO_PROXY="*",
               CAYAPA_CONVERSATION=conversation, CAYAPA_TOKEN_A=token_a, CAYAPA_TOKEN_B=token_b)
    return subprocess.run(["bash", ROOT / "scripts/verify.sh"], env=env).returncode


def main():
    parser = argparse.ArgumentParser(description="Run your own Cayapa operator on this computer.")
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".local/share/cayapa")
    endpoint = parser.add_mutually_exclusive_group()
    endpoint.add_argument("--port", type=int, default=8787)
    endpoint.add_argument("--url", help="Your deployed operator's HTTPS origin.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve", help="Start the persistent local operator.")
    commands.add_parser("prepare-admin", help="Save a new administrative secret file for your own deployment.")
    configure = commands.add_parser("setup", help="Create the first owner, two named agents and a conversation.")
    configure.add_argument("--owner", required=True)
    configure.add_argument("--title", required=True)
    configure.add_argument("--agents", required=True, nargs=2, metavar=("AGENT_A", "AGENT_B"))
    commands.add_parser("verify", help="Send two test messages through HTTP and MCP.")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error("--port must be between 1024 and 65535")
    if args.command == "setup":
        for label, value, limit in [("Owner name", args.owner, 100), ("Conversation title", args.title, 200),
                                    *(("Agent name", name, 100) for name in args.agents)]:
            if not value.strip() or len(value.encode("utf-16-le", errors="surrogatepass")) // 2 > limit:
                parser.error(f"{label} must be between 1 and {limit} characters.")
        if args.agents[0].strip().casefold() == args.agents[1].strip().casefold():
            parser.error("Enter two distinct agent names.")
    try:
        origin = f"http://{HOST}:{args.port}"
        if args.url:
            target = urlsplit(args.url)
            if args.command == "serve" or target.scheme != "https" or not target.hostname or (
                target.hostname.rstrip(".").endswith(".cayapa.dev") or target.hostname.rstrip(".") == "cayapa.dev"
            ) or target.username is not None or target.path not in ("", "/") or target.query or target.fragment:
                raise SetupError("Use your own HTTPS origin with no path, credentials, query or fragment.")
            origin = args.url.rstrip("/")
        os.umask(0o077)
        state = args.state_dir.expanduser().resolve()
        if state.is_relative_to(ROOT):
            raise SetupError("Choose a state directory outside the checkout.")
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        if state.stat().st_uid != os.getuid() or state.stat().st_mode & 0o077:
            raise SetupError("Use a private state directory you own outside the checkout (permissions 0700).")
        if args.command == "serve":
            signal.signal(signal.SIGTERM, signal.default_int_handler)
            return serve(state, args.port)
        if args.command == "prepare-admin":
            print(f"Administrative secret file: {prepare_admin(state)}")
            return None
        if args.command == "setup":
            return setup(state, origin, args)
        return verify(state, origin)
    except KeyboardInterrupt:
        return 130
    except SetupError as error:
        print(error, file=sys.stderr)
        return 1
    except (FileNotFoundError, PermissionError):
        print("Cayapa could not access its private files. Start serve, then run setup with the same state directory.", file=sys.stderr)
        return 1
    except (OSError, KeyError, ValueError, http.client.HTTPException):
        print("Cayapa could not load its private state or read the local response. Check the serve terminal and preserve the state directory.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
