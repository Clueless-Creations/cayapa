import sys

if __name__ == "__main__" and sys.path and sys.path[0] == __file__.rsplit("/", 1)[0]:
    sys.path.pop(0)

import base64
import binascii
import datetime
import errno
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import signal
import stat
import time
import uuid

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey


MAX_SAFE = 9007199254740991
MAX_CONFIG = 16384
MAX_INPUT = 196608
MAX_OUTPUT = 2097152
MAX_STATE = 2097152
MAX_KEY = 4096
MAX_BODY = 98304
MAX_PAYLOAD = 65536
LOCK_SECONDS = 5
PROCESS_SECONDS = 12
FORMAT = "cayapa-python-host-session-1"
OWNER_OPS = {"new", "fork", "rotate", "retire"}
OUTCOMES = {"new": "created", "fork": "forked", "rotate": "rotated", "retire": "retired"}
EVENT_FIELDS = {
    "specversion", "type", "source", "id", "datacontenttype", "data_base64",
    "cayapaowner", "cayapato", "cayapaprofile", "cayapaexpires",
}
TOKEN = r"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
QUOTED = r'"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"'
MEDIA = re.compile(TOKEN + "/" + TOKEN + r"(?: *; *(?:" + TOKEN + "=(?:" + TOKEN + "|" + QUOTED + r"))?)*")
URI_CHARACTERS = r"A-Za-z0-9._~!$&'()*+,;=\-"
PCHAR = re.compile(r"(?:[" + URI_CHARACTERS + r":@]|%[0-9A-Fa-f]{2})*")
QUERY = re.compile(r"(?:[" + URI_CHARACTERS + r":@/?]|%[0-9A-Fa-f]{2})*")
REG_NAME = re.compile(r"(?:[" + URI_CHARACTERS + r"]|%[0-9A-Fa-f]{2})*")
USER_INFO = re.compile(r"(?:[" + URI_CHARACTERS + r":]|%[0-9A-Fa-f]{2})*")


class Rejected(Exception):
    def __init__(self, code="invalid"):
        self.code = code


class Unknown(Exception):
    def __init__(self, code="storage"):
        self.code = code


class LostResult(Exception):
    pass


def require(condition, code="invalid"):
    if not condition:
        raise Rejected(code)


def fields(value, names):
    require(type(value) is dict and set(value) == set(names))


def integer(value, lower, upper):
    return type(value) is int and lower <= value <= upper


def identifier(value):
    return type(value) is str and re.fullmatch(r"[A-Za-z0-9._~-]{1,128}", value) is not None


def absolute_path(value):
    return type(value) is str and 1 <= len(value) <= 4096 and "\x00" not in value and os.path.isabs(value)


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate")
        result[key] = value
    return result


def integer_token(value):
    if not re.fullmatch(r"0|[1-9][0-9]*", value):
        raise ValueError("integer")
    return int(value)


def unsupported_number(value):
    raise ValueError("number")


def check_unicode(value):
    if type(value) is str:
        value.encode("utf-8", "strict")
    elif type(value) is dict:
        for key, item in value.items():
            check_unicode(key)
            check_unicode(item)
    elif type(value) is list:
        for item in value:
            check_unicode(item)


def strict_json(raw):
    try:
        require(not raw.startswith(b"\xef\xbb\xbf"))
        value = json.loads(raw.decode("utf-8", "strict"), object_pairs_hook=unique_object,
                           parse_int=integer_token, parse_float=unsupported_number,
                           parse_constant=unsupported_number)
        check_unicode(value)
        return value
    except (ValueError, UnicodeError, RecursionError, OverflowError) as error:
        raise Rejected() from error


def json_bytes(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def encoded(raw):
    return base64.b64encode(raw).decode("ascii")


def decoded(value, limit):
    require(type(value) is str and len(value) <= ((limit + 2) // 3) * 4)
    try:
        raw = base64.b64decode(value, validate=True)
        require(len(raw) <= limit and encoded(raw) == value)
        return raw
    except (ValueError, binascii.Error) as error:
        raise Rejected() from error


def public_text(raw):
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def public_bytes(value):
    require(type(value) is str and re.fullmatch(r"[A-Za-z0-9_-]{43}", value) is not None)
    try:
        raw = base64.b64decode(value + "=", altchars=b"-_", validate=True)
        require(len(raw) == 32 and public_text(raw) == value)
        return raw
    except (ValueError, binascii.Error) as error:
        raise Rejected() from error


def authority(value):
    if "@" in value:
        user, value = value.rsplit("@", 1)
        if not USER_INFO.fullmatch(user):
            return False
    if value.startswith("["):
        closing = value.find("]")
        if closing < 0:
            return False
        literal, suffix = value[1:closing], value[closing + 1:]
        if suffix and not re.fullmatch(r":[0-9]*", suffix):
            return False
        if re.fullmatch(r"[vV][0-9A-Fa-f]+\.[" + URI_CHARACTERS + r":]+", literal):
            return True
        try:
            if "%" in literal:
                return False
            ipaddress.IPv6Address(literal)
            return True
        except ValueError:
            return False
    if ":" in value:
        value, port = value.rsplit(":", 1)
        if not re.fullmatch(r"[0-9]*", port):
            return False
    return REG_NAME.fullmatch(value) is not None


def uri(value):
    if type(value) is not str or not 1 <= len(value) <= 512:
        return False
    if not re.fullmatch(r"[a-z][a-z0-9+.-]*:[!-~]+", value) or '"' in value or "\\" in value:
        return False
    rest = value.split(":", 1)[1]
    if "#" in rest:
        rest, fragment = rest.split("#", 1)
        if not QUERY.fullmatch(fragment):
            return False
    if "?" in rest:
        rest, query = rest.split("?", 1)
        if not QUERY.fullmatch(query):
            return False
    if rest.startswith("//"):
        host, slash, path = rest[2:].partition("/")
        if not authority(host):
            return False
        rest = slash + path
    return all(PCHAR.fullmatch(segment) is not None for segment in rest.split("/"))


def message(raw):
    require(len(raw) <= MAX_BODY)
    value = strict_json(raw)
    fields(value, EVENT_FIELDS)
    require(all(type(item) is str for item in value.values()))
    require(value["specversion"] == "1.0" and value["type"] == "dev.cayapa.message"
            and value["cayapaprofile"] == "direct/0.3")
    require(all(uri(value[name]) for name in ("source", "cayapaowner", "cayapato")))
    require(identifier(value["id"]))
    media = value["datacontenttype"]
    require(1 <= len(media) <= 255 and all(32 <= ord(char) <= 126 for char in media)
            and MEDIA.fullmatch(media) is not None)
    decoded(value["data_base64"], MAX_PAYLOAD)
    stamp = value["cayapaexpires"]
    require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", stamp) is not None)
    try:
        datetime.datetime(int(stamp[:4]), int(stamp[5:7]), int(stamp[8:10]),
                          int(stamp[11:13]), int(stamp[14:16]), int(stamp[17:19]))
    except ValueError as error:
        raise Rejected() from error
    return value


def read_file(path, limit):
    descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC)
    with os.fdopen(descriptor, "rb") as source:
        require(stat.S_ISREG(os.fstat(source.fileno()).st_mode))
        raw = source.read(limit + 1)
    require(len(raw) <= limit)
    return raw


def key_public(path, private):
    try:
        raw = read_file(path, MAX_KEY)
    except OSError as error:
        if private:
            raise Rejected("unauthorized") from error
        raise Unknown() from error
    label = b"PRIVATE KEY" if private else b"PUBLIC KEY"
    block = rb"-----BEGIN " + label + rb"-----\r?\n[A-Za-z0-9+/=\r\n]+-----END " + label + rb"-----[\r\n]*"
    require(re.fullmatch(block, raw) is not None)
    try:
        if private:
            key = serialization.load_pem_private_key(raw, password=None)
            require(isinstance(key, Ed25519PrivateKey))
            key = key.public_key()
        else:
            key = serialization.load_pem_public_key(raw)
            require(isinstance(key, Ed25519PublicKey))
        return public_text(key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))
    except (ValueError, TypeError) as error:
        raise Rejected() from error


def configuration(path):
    require(absolute_path(path))
    value = strict_json(read_file(path, MAX_CONFIG))
    fields(value, {"owner", "statePath", "limits", "testMode", "faultFile"})
    fields(value["owner"], {"id", "keyId", "publicKeyFile"})
    require(uri(value["owner"]["id"]) and uri(value["owner"]["keyId"]))
    require(absolute_path(value["owner"]["publicKeyFile"]))
    require(absolute_path(value["statePath"]) and absolute_path(value["faultFile"]))
    fields(value["limits"], {"sessions", "intents", "requests"})
    require(integer(value["limits"]["sessions"], 1, 64)
            and integer(value["limits"]["intents"], 1, 8)
            and integer(value["limits"]["requests"], 1, 256))
    require(type(value["testMode"]) is bool)
    return value


def request(raw):
    require(len(raw) <= MAX_INPUT)
    value = strict_json(raw)
    require(type(value) is dict and type(value.get("op")) is str)
    op = value["op"]
    require(op in OWNER_OPS | {"resume", "prepare", "pending"})
    names = {"op", "sessionRef"}
    if op in OWNER_OPS:
        names |= {"requestId", "ownerPrivateKeyFile"}
        if op in {"new", "fork", "rotate"}:
            names |= {"actorKeyId", "actorPrivateKeyFile"}
        if op != "new":
            names.add("expectedRevision")
        if op == "fork":
            names.add("sourceRef")
    else:
        names |= {"expectedRevision", "actorPrivateKeyFile"}
        if op == "prepare":
            names.add("bodyBase64")
    fields(value, names)
    require(identifier(value["sessionRef"]))
    for name in ("requestId", "sourceRef"):
        if name in value:
            require(identifier(value[name]))
    for name in ("ownerPrivateKeyFile", "actorPrivateKeyFile"):
        if name in value:
            require(absolute_path(value[name]))
    if "expectedRevision" in value:
        require(integer(value["expectedRevision"], 1, MAX_SAFE))
    if "actorKeyId" in value:
        require(uri(value["actorKeyId"]))
    if op == "prepare":
        message(decoded(value["bodyBase64"], MAX_BODY))
    return value


def fresh_key(key, owner, used):
    require(key != owner, "unauthorized")
    require(key not in used, "conflict")


def selected(sessions, ref, revision, active):
    require(ref in sessions, "not_found")
    binding = sessions[ref]
    require(binding["revision"] == revision, "conflict")
    if active:
        require(binding["state"] == "active", "retired")
    return binding


def apply_mutation(value, sessions, used, owner, limits):
    op, ref = value["op"], value["sessionRef"]
    if op in {"new", "fork"}:
        if op == "fork":
            require(value["sourceRef"] != ref, "conflict")
            selected(sessions, value["sourceRef"], value["expectedRevision"], True)
        require(ref not in sessions, "conflict")
        require(len(sessions) < limits["sessions"], "capacity")
        fresh_key(value["publicKey"], owner["publicKey"], used)
        require(all(binding["actor"] != value["actor"] for binding in sessions.values()), "conflict")
        sessions[ref] = {"actor": value["actor"], "owner": owner["id"], "keyId": value["keyId"],
                         "publicKey": value["publicKey"], "revision": 1, "state": "active"}
        used.add(value["publicKey"])
    else:
        binding = selected(sessions, ref, value["expectedRevision"], True)
        require(binding["revision"] < MAX_SAFE, "conflict")
        if op == "rotate":
            fresh_key(value["publicKey"], owner["publicKey"], used)
            binding["keyId"] = value["keyId"]
            binding["publicKey"] = value["publicKey"]
            used.add(value["publicKey"])
        else:
            binding["state"] = "retired"
        binding["revision"] += 1


def replay(payload, owner, limits):
    fields(payload, {"owner", "limits", "mutations", "intents"})
    fields(payload["owner"], {"id", "keyId", "publicKey"})
    fields(payload["limits"], {"sessions", "intents", "requests"})
    require(integer(payload["limits"]["sessions"], 1, 64)
            and integer(payload["limits"]["intents"], 1, 8)
            and integer(payload["limits"]["requests"], 1, 256))
    require(payload["owner"] == owner and payload["limits"] == limits)
    require(type(payload["mutations"]) is list and 1 <= len(payload["mutations"]) <= limits["requests"])
    require(type(payload["intents"]) is list and len(payload["intents"]) <= limits["intents"])
    sessions, used, requests = {}, set(), {}
    for mutation in payload["mutations"]:
        require(type(mutation) is dict and mutation.get("op") in OWNER_OPS)
        op = mutation["op"]
        names = {"op", "sessionRef", "requestId", "inputSha256", "inputLength"}
        if op != "new":
            names.add("expectedRevision")
        if op in {"new", "fork", "rotate"}:
            names |= {"keyId", "publicKey"}
        if op in {"new", "fork"}:
            names.add("actor")
        if op == "fork":
            names.add("sourceRef")
        fields(mutation, names)
        require(identifier(mutation["sessionRef"]) and identifier(mutation["requestId"]))
        require(mutation["requestId"] not in requests)
        require(type(mutation["inputSha256"]) is str
                and re.fullmatch(r"[0-9a-f]{64}", mutation["inputSha256"]) is not None)
        require(integer(mutation["inputLength"], 1, MAX_INPUT))
        if "expectedRevision" in mutation:
            require(integer(mutation["expectedRevision"], 1, MAX_SAFE))
        if "sourceRef" in mutation:
            require(identifier(mutation["sourceRef"]))
        if "publicKey" in mutation:
            public_bytes(mutation["publicKey"])
            require(uri(mutation["keyId"]))
        if "actor" in mutation:
            require(type(mutation["actor"]) is str and re.fullmatch(
                r"urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                mutation["actor"]) is not None)
        apply_mutation(mutation, sessions, used, owner, limits)
        requests[mutation["requestId"]] = mutation
    seen = set()
    for intent in payload["intents"]:
        fields(intent, {"sessionRef", "id", "bodyBase64"})
        require(identifier(intent["sessionRef"]) and intent["sessionRef"] in sessions)
        require(identifier(intent["id"]))
        identity = (intent["sessionRef"], intent["id"])
        require(identity not in seen)
        seen.add(identity)
        event = message(decoded(intent["bodyBase64"], MAX_BODY))
        require(event["id"] == intent["id"] and event["source"] == sessions[intent["sessionRef"]]["actor"]
                and event["cayapaowner"] == owner["id"])
    return sessions, used, requests


class Journal:
    def __init__(self, config):
        self.config = config
        self.path = config["statePath"]
        self.lock = None

    def __enter__(self):
        self.lock = os.open(self.path + ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            if not stat.S_ISREG(os.fstat(self.lock).st_mode):
                raise Unknown()
            deadline = time.monotonic() + LOCK_SECONDS
            while True:
                try:
                    fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    return self
                except OSError as error:
                    if error.errno not in {errno.EAGAIN, errno.EACCES}:
                        raise
                    if time.monotonic() >= deadline:
                        raise Unknown() from error
                    time.sleep(0.025)
        except BaseException:
            os.close(self.lock)
            self.lock = None
            raise

    def __exit__(self, exc_type, exc_value, traceback):
        if self.lock is not None:
            os.close(self.lock)

    def read(self, allow_new, owner):
        try:
            raw = read_file(self.path, MAX_STATE)
        except FileNotFoundError as error:
            if not allow_new:
                raise Unknown("continuity") from error
            self.payload = {"owner": owner, "limits": self.config["limits"], "mutations": [], "intents": []}
            self.sessions, self.used, self.requests = {}, set(), {}
            return
        except Rejected as error:
            raise Unknown("continuity") from error
        except OSError as error:
            if error.errno in {errno.ELOOP, errno.EISDIR}:
                raise Unknown("continuity") from error
            raise
        try:
            wrapper = strict_json(raw)
            fields(wrapper, {"format", "sha256", "payload"})
            require(wrapper["format"] == FORMAT)
            require(type(wrapper["sha256"]) is str
                    and wrapper["sha256"] == hashlib.sha256(json_bytes(wrapper["payload"])).hexdigest())
            self.sessions, self.used, self.requests = replay(wrapper["payload"], owner, self.config["limits"])
            self.payload = wrapper["payload"]
        except (Rejected, ValueError, TypeError, KeyError, RecursionError) as error:
            raise Unknown("continuity") from error

    def commit(self):
        payload = json_bytes(self.payload)
        raw = json_bytes({"format": FORMAT, "sha256": hashlib.sha256(payload).hexdigest(), "payload": self.payload})
        if len(raw) > MAX_STATE:
            raise Unknown()
        temporary = self.path + ".next"
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            if not stat.S_ISREG(os.fstat(output.fileno()).st_mode):
                raise Unknown()
            os.fchmod(output.fileno(), 0o600)
            output.truncate(0)
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, self.path)
        sync_parent(self.path)


def sync_parent(path):
    descriptor = os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def armed_fault(config):
    if not config["testMode"]:
        return False
    try:
        value = strict_json(read_file(config["faultFile"], MAX_CONFIG))
    except FileNotFoundError:
        return False
    fields(value, {"operation", "phase"})
    require(value == {"operation": "session", "phase": "after-commit"})
    return True


def execute(config, value, raw):
    with Journal(config) as journal:
        owner = {"id": config["owner"]["id"], "keyId": config["owner"]["keyId"],
                 "publicKey": key_public(config["owner"]["publicKeyFile"], False)}
        journal.read(value["op"] == "new", owner)
        if value["op"] in OWNER_OPS:
            require(key_public(value["ownerPrivateKeyFile"], True) == owner["publicKey"], "unauthorized")
            fingerprint = hashlib.sha256(raw).hexdigest()
            previous = journal.requests.get(value["requestId"])
            if previous is not None:
                require(previous["inputSha256"] == fingerprint and previous["inputLength"] == len(raw), "conflict")
                return {"outcome": OUTCOMES[previous["op"]], "duplicate": True,
                        "session": journal.sessions[previous["sessionRef"]]}
            require(len(journal.requests) < config["limits"]["requests"], "capacity")
            mutation = {"op": value["op"], "sessionRef": value["sessionRef"], "requestId": value["requestId"],
                        "inputSha256": fingerprint, "inputLength": len(raw)}
            for name in ("sourceRef", "expectedRevision"):
                if name in value:
                    mutation[name] = value[name]
            if value["op"] in {"new", "fork", "rotate"}:
                mutation["keyId"] = value["actorKeyId"]
                mutation["publicKey"] = key_public(value["actorPrivateKeyFile"], True)
            if value["op"] in {"new", "fork"}:
                mutation["actor"] = uuid.uuid4().urn
            apply_mutation(mutation, journal.sessions, journal.used, owner, config["limits"])
            fault = armed_fault(config)
            journal.payload["mutations"].append(mutation)
            journal.commit()
            if fault:
                os.unlink(config["faultFile"])
                sync_parent(config["faultFile"])
                raise LostResult()
            return {"outcome": OUTCOMES[value["op"]], "duplicate": False,
                    "session": journal.sessions[value["sessionRef"]]}
        binding = selected(journal.sessions, value["sessionRef"], value["expectedRevision"], False)
        require(key_public(value["actorPrivateKeyFile"], True) == binding["publicKey"], "unauthorized")
        if value["op"] == "pending":
            return {"outcome": "pending", "messages": [
                {"id": intent["id"], "bodyBase64": intent["bodyBase64"]}
                for intent in journal.payload["intents"] if intent["sessionRef"] == value["sessionRef"]]}
        require(binding["state"] == "active", "retired")
        if value["op"] == "resume":
            return {"outcome": "resumed", "session": binding}
        event = message(decoded(value["bodyBase64"], MAX_BODY))
        require(event["source"] == binding["actor"] and event["cayapaowner"] == binding["owner"], "unauthorized")
        for intent in journal.payload["intents"]:
            if intent["sessionRef"] == value["sessionRef"] and intent["id"] == event["id"]:
                require(intent["bodyBase64"] == value["bodyBase64"], "conflict")
                return {"outcome": "prepared", "duplicate": True, "id": event["id"]}
        require(len(journal.payload["intents"]) < config["limits"]["intents"], "capacity")
        journal.payload["intents"].append({"sessionRef": value["sessionRef"], "id": event["id"],
                                           "bodyBase64": value["bodyBase64"]})
        journal.commit()
        return {"outcome": "prepared", "duplicate": False, "id": event["id"]}


def deadline_expired(signum, frame):
    raise Unknown()


def main():
    os.umask(0o077)
    signal.signal(signal.SIGALRM, deadline_expired)
    signal.alarm(PROCESS_SECONDS)
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == "--config")
        config = configuration(sys.argv[2])
        raw = sys.stdin.buffer.read(MAX_INPUT + 1)
        value = request(raw)
        result = execute(config, value, raw)
        status = 0
    except LostResult:
        return 2
    except Rejected as error:
        result, status = {"outcome": "rejected", "code": error.code}, 1
    except Unknown as error:
        result, status = {"outcome": "unknown", "code": error.code}, 2
    except Exception:
        result, status = {"outcome": "unknown", "code": "storage"}, 2
    signal.alarm(0)
    output = json_bytes(result) + b"\n"
    if len(output) > MAX_OUTPUT:
        output, status = b'{"outcome":"unknown","code":"storage"}\n', 2
    sys.stdout.buffer.write(output)
    sys.stdout.buffer.flush()
    return status


if __name__ == "__main__":
    sys.exit(main())
