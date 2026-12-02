"""Local custody for an explicitly requested work session."""

from contextlib import contextmanager
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import stat
import tempfile
import uuid

from .jsonio import ClientError, decode_json, read_bounded


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def state_path(endpoint, selector):
    if not selector or len(selector) > 512:
        raise ClientError("client_input", "Use a nonempty host session selector of at most 512 characters.")
    origin = [endpoint.scheme, endpoint.hostname, endpoint.port]
    directory = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local" / "state")
    return directory / "cayapa" / "sessions" / (digest(json.dumps([origin, selector])) + ".json")


def check_directory(path, create=False):
    if os.name != "posix" and create:
        raise ClientError("client_configuration", "Creating a private work session requires POSIX file permissions.")
    if create:
        path.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = path.lstat()
    if os.name != "posix" or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ClientError("client_configuration", "Session storage requires a private directory owned by this user.")


def load_state(path, base_token):
    try:
        check_directory(path.parent)
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise ClientError("client_configuration", "Session state must be a private regular file owned by this user.")
            state = decode_json(read_bounded(f, 8192))
    except FileNotFoundError:
        return None
    except OSError:
        raise ClientError("client_configuration", "Cannot open this host session's protected state.") from None
    if not isinstance(state, dict) or state.get("version") != 1 or not all(
        isinstance(state.get(key), str) for key in ("parent", "token", "name", "destination")
    ) or not (state.get("actor") is None or isinstance(state["actor"], str)):
        raise ClientError("client_configuration", "The saved work session is invalid.")
    if not hmac.compare_digest(state["parent"], digest(base_token)):
        raise ClientError("client_configuration", "This host session belongs to another configured credential. Restore that credential or select a separate host session.")
    return state


def save_state(path, state, *, create):
    check_directory(path.parent, create=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as f:
        temporary = f.name
        try:
            json.dump(state, f)
            f.flush()
            os.fsync(f.fileno())
            if create:
                try:
                    os.link(temporary, path)
                except FileExistsError:
                    pass
            else:
                os.replace(temporary, path)
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            Path(temporary).unlink(missing_ok=True)


def call_in_session(client, operation, arguments, options, stderr):
    configured = options.session or os.environ.get("CAYAPA_SESSION_ID")
    selector = configured or os.environ.get("CODEX_THREAD_ID")
    generated = not selector
    managed_join = operation == "request_session_join" and options.command == "join"
    use_base = options.use_connection or (options.command == "join" and options.as_current)
    if use_base and options.session:
        raise ClientError("client_input", "Select either a managed work session or the configured credential.")
    if managed_join and use_base and options.new_request:
        raise ClientError("client_input", "Use --new-request only for an unfinished managed admission.")
    if managed_join and use_base:
        arguments = {**arguments, "intentKey": digest(json.dumps(arguments, sort_keys=True))}
        managed_join = False
    if not managed_join and (use_base or not selector or operation == "capabilities"):
        return client.call(operation, arguments)
    if generated:
        selector = uuid.uuid4().hex
        print(f"Resume with cayapa --session {selector} or set CAYAPA_SESSION_ID={selector}.", file=stderr, flush=True)
    path = state_path(client.endpoint, selector)
    base = client.token
    state = load_state(path, base)
    if not managed_join:
        if state is None:
            raise ClientError("client_configuration", "No work session exists for this chat. Run cayapa join first, or use cayapa --as-current for the configured credential.")
        if not state["actor"]:
            raise ClientError("client_session_pending", "Finish the pending join by repeating the original join command after approval.")
        client.token = state["token"]
        return client.call(operation, arguments)

    result = request_managed_join(client, arguments, path, base, options.new_request)
    if generated:
        result = {**result, "localSession": selector}
    return result


@contextmanager
def admission_lock(path):
    check_directory(path.parent, create=True)
    import fcntl

    descriptor = os.open(path.with_suffix(".lock"), os.O_NOFOLLOW | os.O_RDWR | os.O_CREAT | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ClientError("client_configuration", "The session lock must be a private regular file owned by this user.")
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def request_key(token, arguments):
    return hmac.new(token.encode("ascii"), json.dumps(arguments, sort_keys=True).encode(), hashlib.sha256).hexdigest()


def request_managed_join(client, arguments, path, base, new_request=False):
    with admission_lock(path):
        state = load_state(path, base)
        return perform_join(client, arguments, path, base, new_request, state)


def perform_join(client, arguments, path, base, new_request, state):
    operation = "request_session_join"
    if state is None:
        initial = {
            "version": 1, "parent": digest(base), "token": "cyp_" + secrets.token_urlsafe(32),
            "name": arguments["name"], "destination": arguments["conversation"], "actor": None,
            "attempt": uuid.uuid4().hex,
        }
        save_state(path, initial, create=True)
        state = load_state(path, base)
    elif new_request and not state.get("previous"):
        if state["actor"]:
            raise ClientError("client_input", "This session already joined. Request access to another conversation using the same name.")
        old_attempt = state.get("attempt") or request_key(state["token"], {"name": state["name"], "conversation": state["destination"]})
        state["previous"] = {key: state[key] for key in ("name", "destination", "attempt", "supersedes") if key in state}
        state.update(name=arguments["name"], destination=arguments["conversation"], attempt=uuid.uuid4().hex, supersedes=old_attempt)
        save_state(path, state, create=False)
    if state["name"] != arguments["name"] or (not state["actor"] and state["destination"] != arguments["conversation"]):
        raise ClientError("client_input", "Repeat the pending request unchanged, or use --new-request to replace the first admission.")
    request = dict(arguments)
    request["intentKey"] = request_key(state["token"], arguments)
    if state["actor"]:
        client.token = state["token"]
    else:
        request["sessionKeyHash"] = digest(state["token"])
        request["intentKey"] = state.get("attempt", request["intentKey"])
        if state.get("supersedes"):
            request["supersedesIntentKey"] = state["supersedes"]
    result = client.call(operation, request)
    if not result["ok"] and state.get("previous") and result["error"].get("code") in {"invalid", "conflict", "unauthorized", "not_found"}:
        previous = state.pop("previous")
        state.pop("supersedes", None)
        state.pop("attempt", None)
        state.update(previous)
        save_state(path, state, create=False)
    if result["ok"]:
        value = result["value"]
        if not isinstance(value, dict) or value.get("status") not in {"pending", "joined", "declined"}:
            raise ClientError("client_response", "The operator returned an unknown join status.")
        if state.pop("previous", None):
            save_state(path, state, create=False)
        if value["status"] == "joined" and not state["actor"]:
            client.token = state["token"]
            identity = client.call("whoami", {})
            if not identity["ok"]:
                return identity
            identity_value = identity["value"]
            actor_data = identity_value.get("actor") if isinstance(identity_value, dict) else None
            actor = actor_data.get("id") if isinstance(actor_data, dict) else None
            if not actor or actor != value.get("actorId"):
                raise ClientError("client_response", "The joined identity does not match this session's credential.")
            state["actor"] = actor
            save_state(path, state, create=False)
            result = client.call(operation, {**arguments, "intentKey": request_key(state["token"], arguments)})
    return result


PRE_JOIN_METHODS = frozenset({
    "server/discover", "initialize", "ping", "tools/list", "prompts/list",
    "prompts/get", "events/list", "notifications/initialized",
})


class BridgeSession:
    def __init__(self, client, selector):
        self.client = client
        self.base = client.token
        self.path = state_path(client.endpoint, selector)

    def select_credential(self, method, params):
        state = load_state(self.path, self.base)
        if state and state["actor"]:
            self.client.token = state["token"]
        elif method in PRE_JOIN_METHODS:
            self.client.token = self.base
        else:
            raise ClientError("client_session_pending", "Join and approve this work session before using participant tools or Events.")

    def request_join(self, arguments):
        if not isinstance(arguments, dict) or set(arguments) - {"name", "conversation", "intentKey", "newRequest"}:
            raise ClientError("client_input", "Supply the work-session name and conversation.")
        name = arguments.get("name")
        destination = arguments.get("conversation")
        if not isinstance(name, str) or not name.strip() or len(name) > 80 or not isinstance(destination, str) or not destination.strip() or len(destination) > 512:
            raise ClientError("client_input", "Supply a name of up to 80 characters and a conversation of up to 512 characters.")
        restart = arguments.get("newRequest", False)
        if not isinstance(restart, bool):
            raise ClientError("client_input", "newRequest must be a boolean.")
        self.client.token = self.base
        return request_managed_join(self.client, {"name": name.strip(), "conversation": destination.strip()},
                                    self.path, self.base, restart)


def bridge_context(client, options):
    if options.use_connection:
        raise ClientError("client_configuration", "The MCP bridge requires its own managed work session.")
    selector = options.session or os.environ.get("CAYAPA_SESSION_ID") or os.environ.get("CODEX_THREAD_ID")
    if not selector:
        raise ClientError("client_configuration", "Start one MCP process per chat with its own stable CAYAPA_SESSION_ID or --session. A Codex host can supply CODEX_THREAD_ID.")
    return BridgeSession(client, selector)
