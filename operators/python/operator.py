import sys

if __name__ == "__main__" and sys.path and sys.path[0] == __file__.rsplit("/", 1)[0]:
    sys.path.pop(0)

import argparse
import base64
import binascii
import datetime
import hashlib
import http.client
import http.server
import ipaddress
import json
import os
import queue
import re
import secrets
import socket
import socketserver
import sqlite3
import ssl
import threading
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey


MAX_SAFE = 9007199254740991
MAX_BODY = 98304
MAX_PAYLOAD = 65536
MAX_HEADERS = 16384
MAX_RESPONSE = 65536
REQUEST_SECONDS = 10
MAX_CONNECTIONS = 32
LOCAL_PAGE_BYTES = 1048576
ACK_RETENTION_SECONDS = 86400
MESSAGE_PATH = "/cayapa/v0.3/messages"
DELEGATION_PATH = "/cayapa/v0.3/delegations/revoke"
ADMISSION_PATH = "/cayapa/v0.3/admissions/revoke"
CAPABILITIES_PATH = "/cayapa/v0.3/capabilities"
CONTROL_PATHS = {DELEGATION_PATH, ADMISSION_PATH}
SIGNED_PATHS = {MESSAGE_PATH, *CONTROL_PATHS}
EVENT_FIELDS = {
    "specversion", "type", "source", "id", "datacontenttype", "data_base64",
    "cayapaowner", "cayapato", "cayapaprofile", "cayapaexpires",
}
PROBLEM_CODES = {
    "invalid": 400, "unauthorized": 401, "not_admitted": 403,
    "conflict": 409, "replay": 409, "expired": 410, "too_large": 413,
    "unsupported_media_type": 415, "unsupported_profile": 422, "capacity": 429,
}
PROTECTED_HEADERS = {
    "host", "content-type", "content-length", "content-digest", "signature-input",
    "signature", "cayapa-delegation",
}
CAPABILITIES = {
    "coreVersion": "0.3", "profiles": ["direct/0.3"],
    "bindings": ["http-message/0.3"], "security": ["http-signatures/0.3"],
    "limits": {"maxBodyBytes": MAX_BODY, "maxPayloadBytes": MAX_PAYLOAD,
               "maxMessageLifetimeSeconds": 86400, "maxDelegationLifetimeSeconds": 900,
               "maxSignatureLifetimeSeconds": 60},
}
TOKEN = r"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
QUOTED = r'"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"'
MEDIA = re.compile(TOKEN + "/" + TOKEN + r"(?: *; *(?:" + TOKEN + "=(?:" + TOKEN + "|" + QUOTED + r"))?)*")
URI_BASE = r"A-Za-z0-9._~!$&'()*+,;=\-"
PCHAR = re.compile(r"(?:[" + URI_BASE + r":@]|%[0-9A-Fa-f]{2})*")
QUERY_PART = re.compile(r"(?:[" + URI_BASE + r":@/?]|%[0-9A-Fa-f]{2})*")
REG_NAME = re.compile(r"(?:[" + URI_BASE + r"]|%[0-9A-Fa-f]{2})*")
USER_INFO = re.compile(r"(?:[" + URI_BASE + r":]|%[0-9A-Fa-f]{2})*")
BASE_COMPONENTS = '("@method" "@target-uri" "content-type" "content-digest"'


class Refusal(Exception):
    def __init__(self, code):
        self.code = code
        self.status = PROBLEM_CODES[code]
        super().__init__(code)


class LocalRefusal(Refusal):
    def __init__(self, code):
        self.code = code
        self.status = 0
        Exception.__init__(self, code)


def require(condition, code="invalid"):
    if not condition:
        raise Refusal(code)


def safe_integer(value):
    return type(value) is int and 0 <= value <= MAX_SAFE


def numeric_integer(value):
    return type(value) in {int, float} and 0 <= value <= MAX_SAFE and value == int(value)


def object_fields(value, names, code="invalid"):
    require(type(value) is dict and set(value) == set(names), code)


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate")
        value[key] = item
    return value


def invalid_constant(value):
    raise ValueError("number")


def integer_token(value):
    if not re.fullmatch(r"0|[1-9][0-9]*", value):
        raise ValueError("integer")
    return int(value)


def valid_unicode(value):
    if isinstance(value, str):
        value.encode("utf-8", "strict")
    elif isinstance(value, dict):
        for key, item in value.items():
            valid_unicode(key)
            valid_unicode(item)
    elif isinstance(value, list):
        for item in value:
            valid_unicode(item)


def strict_json(raw, code="invalid", strict_integers=False):
    try:
        if raw.startswith(b"\xef\xbb\xbf"):
            raise ValueError("bom")
        value = json.loads(raw.decode("utf-8", "strict"), object_pairs_hook=unique_object,
                           parse_constant=invalid_constant,
                           parse_int=integer_token if strict_integers else int)
        valid_unicode(value)
        return value
    except (ValueError, UnicodeError, RecursionError, OverflowError) as error:
        raise Refusal(code) from error


def json_bytes(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("utf-8")


def b64encode(raw):
    return base64.b64encode(raw).decode("ascii")


def b64decode(value, code="invalid"):
    require(type(value) is str, code)
    try:
        raw = base64.b64decode(value, validate=True)
        require(b64encode(raw) == value, code)
        return raw
    except (ValueError, binascii.Error) as error:
        raise Refusal(code) from error


def url64decode(value, code="unauthorized"):
    require(type(value) is str and re.fullmatch(r"[A-Za-z0-9_-]+", value), code)
    try:
        raw = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        require(base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") == value, code)
        return raw
    except (ValueError, binascii.Error) as error:
        raise Refusal(code) from error


def valid_identifier(value):
    return type(value) is str and re.fullmatch(r"[A-Za-z0-9._~-]{1,128}", value) is not None


def valid_authority(authority):
    if "@" in authority:
        user, authority = authority.rsplit("@", 1)
        if not USER_INFO.fullmatch(user):
            return False
    if authority.startswith("["):
        closing = authority.find("]")
        if closing == -1:
            return False
        literal = authority[1:closing]
        suffix = authority[closing + 1:]
        if suffix and not re.fullmatch(r":[0-9]*", suffix):
            return False
        if re.fullmatch(r"[vV][0-9A-Fa-f]+\.[" + URI_BASE + r":]+", literal):
            return True
        try:
            if "%" in literal:
                return False
            ipaddress.IPv6Address(literal)
            return True
        except ValueError:
            return False
    if ":" in authority:
        host, port = authority.rsplit(":", 1)
        if not re.fullmatch(r"[0-9]*", port):
            return False
    else:
        host = authority
    return REG_NAME.fullmatch(host) is not None


def valid_uri(value):
    if type(value) is not str or not 1 <= len(value) <= 512:
        return False
    if not re.fullmatch(r"[a-z][a-z0-9+.-]*:[!-~]+", value) or '"' in value or "\\" in value:
        return False
    remainder = value.split(":", 1)[1]
    if "#" in remainder:
        remainder, fragment = remainder.split("#", 1)
        if not QUERY_PART.fullmatch(fragment):
            return False
    if "?" in remainder:
        remainder, query_part = remainder.split("?", 1)
        if not QUERY_PART.fullmatch(query_part):
            return False
    if remainder.startswith("//"):
        authority, slash, path = remainder[2:].partition("/")
        if not valid_authority(authority):
            return False
        remainder = slash + path
    return all(PCHAR.fullmatch(segment) is not None for segment in remainder.split("/"))


def canonical_origin(value):
    require(type(value) is str)
    matched = re.fullmatch(r"https://([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?", value)
    require(matched is not None)
    host, port_text = matched.groups()
    port = int(port_text) if port_text else 443
    require(1 <= port <= 65535 and port_text != "443" and len(host) <= 253)
    require(all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                for label in host.split(".")))
    if re.fullmatch(r"[0-9.]+", host):
        try:
            require(str(ipaddress.IPv4Address(host)) == host)
        except ValueError as error:
            raise Refusal("invalid") from error
    return host, port, value[8:]


def endpoint_parts(endpoint):
    require(type(endpoint) is str)
    matched = re.fullmatch(r"(https://[^/]+)(/[^?#]*)", endpoint)
    require(matched is not None)
    origin, path = matched.groups()
    host, port, authority = canonical_origin(origin)
    require(path in SIGNED_PATHS)
    return origin, host, port, authority, path


def timestamp(value):
    require(type(value) is str and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", value))
    try:
        parsed = datetime.datetime(int(value[0:4]), int(value[5:7]), int(value[8:10]),
                                   int(value[11:13]), int(value[14:16]), int(value[17:19]),
                                   tzinfo=datetime.timezone.utc)
        return int(parsed.timestamp())
    except (ValueError, OverflowError) as error:
        raise Refusal("invalid") from error


def message_body(raw):
    require(len(raw) <= MAX_BODY, "too_large")
    event = strict_json(raw)
    object_fields(event, EVENT_FIELDS)
    require(all(type(value) is str for value in event.values()))
    require(event["cayapaprofile"] == "direct/0.3", "unsupported_profile")
    require(event["specversion"] == "1.0" and event["type"] == "dev.cayapa.message")
    require(all(valid_uri(event[field]) for field in ("source", "cayapaowner", "cayapato")))
    require(valid_identifier(event["id"]))
    media = event["datacontenttype"]
    require(1 <= len(media) <= 255 and all(32 <= ord(character) <= 126 for character in media)
            and MEDIA.fullmatch(media))
    require(len(event["data_base64"]) <= 87384, "too_large")
    require(len(b64decode(event["data_base64"])) <= MAX_PAYLOAD, "too_large")
    return event, timestamp(event["cayapaexpires"])


def control_body(raw, path):
    value = strict_json(raw)
    target = "delegation_jti" if path == DELEGATION_PATH else "admission_id"
    object_fields(value, {"issuer", "audience", target, "request_id"})
    require(all(type(item) is str for item in value.values()))
    require(valid_uri(value["issuer"]) and valid_uri(value["audience"]))
    require(valid_identifier(value[target]) and valid_identifier(value["request_id"]))
    return value, target


def raw_public(key):
    return key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def check_actor_key_separation(public_bytes, pins):
    require(all(raw_public(owner_key) != public_bytes for owner_key in pins.values()), "unauthorized")


def check_delegation_time(claims, now):
    require(claims["iat"] <= claims["nbf"] < claims["exp"], "unauthorized")
    require(claims["exp"] - claims["iat"] <= 900, "unauthorized")
    require(claims["iat"] <= now + 30 and claims["nbf"] <= now < claims["exp"], "unauthorized")


def delegation(token, pins, event):
    require(type(token) is str and len(token) <= 8192 and token.isascii(), "unauthorized")
    parts = token.split(".")
    require(len(parts) == 3, "unauthorized")
    header = strict_json(url64decode(parts[0]), "unauthorized", True)
    claims = strict_json(url64decode(parts[1]), "unauthorized", True)
    signature = url64decode(parts[2])
    object_fields(header, {"typ", "alg", "kid"}, "unauthorized")
    require(header["typ"] == "cayapa-delegation+jwt" and header["alg"] == "Ed25519"
            and valid_uri(header["kid"]), "unauthorized")
    object_fields(claims, {"iss", "sub", "aud", "iat", "nbf", "exp", "jti", "scope", "cnf"}, "unauthorized")
    require(all(valid_uri(claims[name]) for name in ("iss", "sub", "aud")), "unauthorized")
    require(all(safe_integer(claims[name]) for name in ("iat", "nbf", "exp")), "unauthorized")
    require(valid_identifier(claims["jti"]) and claims["scope"] == "cayapa:deliver", "unauthorized")
    object_fields(claims["cnf"], {"jwk"}, "unauthorized")
    jwk = claims["cnf"]["jwk"]
    object_fields(jwk, {"kty", "crv", "x", "kid"}, "unauthorized")
    require(jwk["kty"] == "OKP" and jwk["crv"] == "Ed25519" and valid_uri(jwk["kid"]), "unauthorized")
    public_bytes = url64decode(jwk["x"])
    require(len(public_bytes) == 32 and len(signature) == 64, "unauthorized")
    owner_key = pins.get((claims["iss"], header["kid"]))
    require(owner_key is not None, "unauthorized")
    check_actor_key_separation(public_bytes, pins)
    try:
        owner_key.verify(signature, (parts[0] + "." + parts[1]).encode("ascii"))
    except InvalidSignature as error:
        raise Refusal("unauthorized") from error
    require(event["source"] == claims["sub"] and event["cayapaowner"] == claims["iss"]
            and event["cayapato"] == claims["aud"], "unauthorized")
    check_delegation_time(claims, int(time.time()))
    return claims, header["kid"], Ed25519PublicKey.from_public_bytes(public_bytes)


def components(delivery):
    return BASE_COMPONENTS + (' "cayapa-delegation")' if delivery else ")")


def signature_parameters(delivery, created, expires, nonce, key_id):
    tag = "cayapa-delivery-0.3" if delivery else "cayapa-control-0.3"
    return (components(delivery) + f';created={created};expires={expires};nonce="{nonce}";'
            + f'keyid="{key_id}";alg="ed25519";tag="{tag}"')


def parse_signature_input(value, delivery):
    tag = "cayapa-delivery-0.3" if delivery else "cayapa-control-0.3"
    pattern = (re.escape("sig1=" + components(delivery))
               + r';created=(0|[1-9][0-9]*);expires=(0|[1-9][0-9]*);nonce="([0-9a-f]{32})";'
               + r'keyid="([^"\\]+)";alg="ed25519";tag="' + re.escape(tag) + '"')
    matched = re.fullmatch(pattern, value)
    require(matched is not None, "unauthorized")
    created_text, expires_text, nonce, key_id = matched.groups()
    require(valid_uri(key_id) and len(created_text) <= 16 and len(expires_text) <= 16, "unauthorized")
    return {"created": int(created_text), "expires": int(expires_text), "nonce": nonce, "keyId": key_id}


def signature_base(target, content_type, digest, signature_input, token=None):
    lines = ['"@method": POST', '"@target-uri": ' + target,
             '"content-type": ' + content_type, '"content-digest": ' + digest]
    if token is not None:
        lines.append('"cayapa-delegation": ' + token)
    lines.append('"@signature-params": ' + signature_input.removeprefix("sig1="))
    return "\n".join(lines).encode("utf-8")


def check_signature_time(parameters, now, delegation_expiry=None):
    created, expires = parameters["created"], parameters["expires"]
    require(created <= now + 30 and created < expires and expires - created <= 60 and now < expires,
            "unauthorized")
    require(delegation_expiry is None or expires <= delegation_expiry, "unauthorized")


def verify_signature(headers, raw, target, delivery, key):
    digest = "sha-256=:" + b64encode(hashlib.sha256(raw).digest()) + ":"
    require(headers.get("content-digest") == digest, "unauthorized")
    signature_input = headers.get("signature-input", "")
    parameters = parse_signature_input(signature_input, delivery)
    matched = re.fullmatch(r"sig1=:([A-Za-z0-9+/]+={0,2}):", headers.get("signature", ""))
    require(matched is not None, "unauthorized")
    signature = b64decode(matched.group(1), "unauthorized")
    require(len(signature) == 64, "unauthorized")
    base = signature_base(target, headers["content-type"], digest, signature_input,
                          headers.get("cayapa-delegation") if delivery else None)
    try:
        key.verify(signature, base)
    except InvalidSignature as error:
        raise Refusal("unauthorized") from error
    return parameters


def absolute_path(value):
    require(type(value) is str and os.path.isabs(value))
    return value


def read_file(path, bound):
    with open(path, "rb") as stream:
        raw = stream.read(bound + 1)
    require(len(raw) <= bound)
    return raw


def load_config(path):
    value = strict_json(read_file(absolute_path(path), 1048576))
    require(type(value) is dict)
    canonical_origin(value.get("origin"))
    absolute_path(value.get("statePath"))
    absolute_path(value.get("clientCaFile"))
    require(type(value.get("recipient")) is dict)
    require(valid_uri(value["recipient"].get("actor")) and valid_uri(value["recipient"].get("owner")))
    limits = value.get("limits", {})
    require(type(limits) is dict and not (set(limits) - {
        "nonces", "messages", "controls", "handoffs", "acknowledgments", "admissions",
    }))
    value["limits"] = {name: limits.get(name, 4096) for name in ("nonces", "messages", "controls")}
    for name, fallback in (("handoffs", "messages"), ("acknowledgments", "controls"), ("admissions", "controls")):
        value["limits"][name] = limits.get(name, value["limits"][fallback])
    if "admissions" not in limits and type(value.get("admissions")) is list:
        value["limits"]["admissions"] = max(value["limits"]["admissions"], len(value["admissions"]))
    require(all(safe_integer(limit) and limit > 0 for limit in value["limits"].values()))
    require(type(value.get("testMode", False)) is bool)
    if "faultFile" in value:
        absolute_path(value["faultFile"])
    return value


def load_pins(config):
    require(type(config.get("trustedOwners")) is list)
    pins = {}
    for item in config["trustedOwners"]:
        require(type(item) is dict and valid_uri(item.get("owner")) and valid_uri(item.get("keyId")))
        pair = item["owner"], item["keyId"]
        require(pair not in pins)
        key = serialization.load_pem_public_key(read_file(absolute_path(item.get("publicKeyFile")), 8192))
        require(isinstance(key, Ed25519PublicKey))
        pins[pair] = key
    require(any(owner == config["recipient"]["owner"] for owner, key_id in pins))
    return pins


class Store:
    def __init__(self, config):
        self.config = config
        self.path = config["statePath"]
        self.lock = threading.Lock()
        self.fault_lock = threading.Lock()
        admissions = config.get("admissions", [])
        require(type(admissions) is list and len(admissions) <= config["limits"]["admissions"])
        identifiers = set()
        for grant in admissions:
            require(type(grant) is dict and valid_identifier(grant.get("id")))
            require(grant["id"] not in identifiers)
            identifiers.add(grant["id"])
            require(all(valid_uri(grant.get(name)) for name in ("owner", "actor", "recipient")))
            require(grant["recipient"] == config["recipient"]["actor"] and grant.get("scope") == "cayapa:deliver")
            require(safe_integer(grant.get("notBefore")) and safe_integer(grant.get("expiresAt"))
                    and grant["notBefore"] < grant["expiresAt"] and type(grant.get("active")) is bool)
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        connection = self.connect()
        try:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("BEGIN IMMEDIATE")
            for statement in (
                "CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL)",
                "CREATE TABLE IF NOT EXISTS admissions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, actor TEXT NOT NULL, recipient TEXT NOT NULL, scope TEXT NOT NULL, not_before INTEGER NOT NULL, expires_at INTEGER NOT NULL, active INTEGER NOT NULL)",
                "CREATE TABLE IF NOT EXISTS nonces (public_key BLOB NOT NULL, nonce TEXT NOT NULL, until_time INTEGER NOT NULL, PRIMARY KEY(public_key,nonce))",
                "CREATE TABLE IF NOT EXISTS messages (source TEXT NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(source,id))",
                "CREATE TABLE IF NOT EXISTS handoffs (sequence INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL, receipt TEXT NOT NULL, UNIQUE(source,id))",
                "CREATE TABLE IF NOT EXISTS acknowledgments (source TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, acknowledged_at INTEGER NOT NULL, retain_until INTEGER NOT NULL, PRIMARY KEY(source,id))",
                "CREATE TABLE IF NOT EXISTS controls (issuer TEXT NOT NULL, request_id TEXT NOT NULL, path TEXT NOT NULL, body BLOB NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(issuer,request_id))",
                "CREATE TABLE IF NOT EXISTS revoked_delegations (issuer TEXT NOT NULL, jti TEXT NOT NULL, PRIMARY KEY(issuer,jti))",
                "CREATE TABLE IF NOT EXISTS revoked_admissions (id TEXT PRIMARY KEY)",
                "CREATE INDEX IF NOT EXISTS nonce_expiry ON nonces(until_time)",
                "CREATE INDEX IF NOT EXISTS message_expiry ON messages(expires_at)",
                "CREATE INDEX IF NOT EXISTS acknowledgment_expiry ON acknowledgments(retain_until)",
                "CREATE INDEX IF NOT EXISTS admission_tuple ON admissions(owner,actor,recipient,scope)",
            ):
                connection.execute(statement)
            recipient = json_bytes(config["recipient"]).decode("ascii")
            installed = connection.execute("SELECT value FROM metadata WHERE name='recipient'").fetchone()
            if installed is None:
                connection.execute("INSERT INTO metadata VALUES ('recipient',?)", (recipient,))
                for grant in admissions:
                    connection.execute("INSERT INTO admissions VALUES (?,?,?,?,?,?,?,?)",
                                       (grant["id"], grant["owner"], grant["actor"], grant["recipient"],
                                        grant["scope"], grant["notBefore"], grant["expiresAt"], int(grant["active"])))
            else:
                require(strict_json(installed[0].encode("ascii")) == config["recipient"])
            migrated = connection.execute("SELECT value FROM metadata WHERE name='local_custody_schema'").fetchone()
            if migrated is None:
                count = connection.execute("SELECT count(*) FROM messages").fetchone()[0]
                require(count <= config["limits"]["handoffs"], "capacity")
                connection.execute("INSERT INTO handoffs (source,id,body,digest,expires_at,receipt) SELECT source,id,body,digest,expires_at,receipt FROM messages ORDER BY rowid")
                connection.execute("INSERT INTO metadata VALUES ('local_custody_schema','1')")
            else:
                require(migrated[0] == "1")
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()
        os.chmod(self.path, 0o600)

    def connect(self):
        connection = sqlite3.connect(self.path, timeout=5, isolation_level=None)
        connection.execute("PRAGMA synchronous=FULL")
        return connection

    def reserve_nonce(self, connection, public_bytes, parameters, now):
        connection.execute("DELETE FROM nonces WHERE until_time < ?", (now,))
        found = connection.execute("SELECT 1 FROM nonces WHERE public_key=? AND nonce=?",
                                   (public_bytes, parameters["nonce"])).fetchone()
        require(found is None, "replay")
        count = connection.execute("SELECT count(*) FROM nonces").fetchone()[0]
        require(count < self.config["limits"]["nonces"], "capacity")
        connection.execute("INSERT INTO nonces VALUES (?,?,?)",
                           (public_bytes, parameters["nonce"], parameters["expires"] + 30))

    def accept(self, raw, event, expires_at, claims, issuer_key_id, actor_key, parameters, pins):
        actor_public_bytes = raw_public(actor_key)
        with self.lock:
            connection = self.connect()
            try:
                connection.execute("BEGIN IMMEDIATE")
                now = int(time.time())
                check_signature_time(parameters, now, claims["exp"])
                check_delegation_time(claims, now)
                require((claims["iss"], issuer_key_id) in pins, "unauthorized")
                check_actor_key_separation(actor_public_bytes, pins)
                require(claims["aud"] == self.config["recipient"]["actor"], "unauthorized")
                revoked = connection.execute("SELECT 1 FROM revoked_delegations WHERE issuer=? AND jti=?",
                                             (claims["iss"], claims["jti"])).fetchone()
                require(revoked is None, "unauthorized")
                admitted = connection.execute(
                    "SELECT 1 FROM admissions WHERE owner=? AND actor=? AND recipient=? AND scope=? AND active=1 AND not_before<=? AND expires_at>? AND id NOT IN (SELECT id FROM revoked_admissions) LIMIT 1",
                    (claims["iss"], claims["sub"], claims["aud"], "cayapa:deliver", now, now)).fetchone()
                require(admitted is not None, "not_admitted")
                require(expires_at > now, "expired")
                require(expires_at <= now + 86400)
                self.reserve_nonce(connection, actor_public_bytes, parameters, now)
                connection.execute("DELETE FROM messages WHERE expires_at <= ?", (now,))
                connection.execute("DELETE FROM acknowledgments WHERE retain_until <= ?", (now,))
                retained = connection.execute("SELECT body,receipt FROM messages WHERE source=? AND id=?",
                                              (event["source"], event["id"])).fetchone()
                if retained is not None:
                    require(retained[0] == raw, "conflict")
                    receipt = strict_json(retained[1].encode("ascii"))
                    receipt["duplicate"] = True
                    status = 200
                else:
                    pending = connection.execute("SELECT 1 FROM handoffs WHERE source=? AND id=?",
                                                 (event["source"], event["id"])).fetchone()
                    acknowledged = connection.execute("SELECT 1 FROM acknowledgments WHERE source=? AND id=?",
                                                      (event["source"], event["id"])).fetchone()
                    require(pending is None and acknowledged is None, "conflict")
                    count = connection.execute("SELECT count(*) FROM messages").fetchone()[0]
                    require(count < self.config["limits"]["messages"], "capacity")
                    pending_count = connection.execute("SELECT count(*) FROM handoffs").fetchone()[0]
                    require(pending_count < self.config["limits"]["handoffs"], "capacity")
                    receipt = {
                        "coreVersion": "0.3", "profile": "direct/0.3", "outcome": "accepted",
                        "delivery": "receiver-custody", "source": event["source"], "id": event["id"],
                        "to": event["cayapato"], "bodySha256": hashlib.sha256(raw).hexdigest(),
                        "acceptedAt": now, "expiresAt": expires_at, "duplicate": False,
                    }
                    connection.execute("INSERT INTO messages VALUES (?,?,?,?,?,?)",
                                       (event["source"], event["id"], raw, receipt["bodySha256"], expires_at,
                                        json_bytes(receipt).decode("ascii")))
                    connection.execute("INSERT INTO handoffs (source,id,body,digest,expires_at,receipt) VALUES (?,?,?,?,?,?)",
                                       (event["source"], event["id"], raw, receipt["bodySha256"], expires_at,
                                        json_bytes(receipt).decode("ascii")))
                    status = 201
                connection.commit()
                return status, receipt
            except Exception:
                connection.rollback()
                raise
            finally:
                connection.close()

    def revoke(self, raw, body, target, path, key, parameters, pins):
        with self.lock:
            connection = self.connect()
            try:
                connection.execute("BEGIN IMMEDIATE")
                now = int(time.time())
                check_signature_time(parameters, now)
                pinned = pins.get((body["issuer"], parameters["keyId"]))
                require(pinned is not None and raw_public(pinned) == raw_public(key), "unauthorized")
                require(body["audience"] == self.config["recipient"]["actor"], "unauthorized")
                require(path != ADMISSION_PATH or body["issuer"] == self.config["recipient"]["owner"],
                        "not_admitted")
                self.reserve_nonce(connection, raw_public(key), parameters, now)
                retained = connection.execute("SELECT path,body,receipt FROM controls WHERE issuer=? AND request_id=?",
                                              (body["issuer"], body["request_id"])).fetchone()
                if retained is not None:
                    require(retained[0] == path and retained[1] == raw, "conflict")
                    receipt = strict_json(retained[2].encode("ascii"))
                    receipt["duplicate"] = True
                else:
                    count = connection.execute("SELECT count(*) FROM controls").fetchone()[0]
                    require(count < self.config["limits"]["controls"], "capacity")
                    receipt = {"coreVersion": "0.3", "outcome": "revoked", "scope": "receiver",
                               "request_id": body["request_id"], "effectiveAt": now, "duplicate": False}
                    if path == DELEGATION_PATH:
                        connection.execute("INSERT OR IGNORE INTO revoked_delegations VALUES (?,?)",
                                           (body["issuer"], body[target]))
                    else:
                        connection.execute("INSERT OR IGNORE INTO revoked_admissions VALUES (?)", (body[target],))
                        connection.execute("UPDATE admissions SET active=0 WHERE id=?", (body[target],))
                    connection.execute("INSERT INTO controls VALUES (?,?,?,?,?)",
                                       (body["issuer"], body["request_id"], path, raw, json_bytes(receipt).decode("ascii")))
                connection.commit()
                return 200, receipt
            except Exception:
                connection.rollback()
                raise
            finally:
                connection.close()

    def consume_fault(self, operation):
        if not self.config.get("testMode") or "faultFile" not in self.config:
            return False
        with self.fault_lock:
            try:
                value = strict_json(read_file(self.config["faultFile"], 4096))
                if value != {"operation": operation, "phase": "after-commit"}:
                    return False
                os.unlink(self.config["faultFile"])
                return True
            except (OSError, Refusal):
                return False

    def receive(self, request):
        require(type(request) is dict and not (set(request) - {"after", "limit", "maxBytes"}))
        after, limit, byte_limit = request.get("after", 0), request.get("limit", 10), request.get("maxBytes", LOCAL_PAGE_BYTES)
        require(safe_integer(after) and type(limit) is int and 1 <= limit <= 100)
        require(type(byte_limit) is int and 1024 <= byte_limit <= LOCAL_PAGE_BYTES)
        connection = self.connect()
        try:
            connection.execute("PRAGMA query_only=ON")
            connection.execute("BEGIN")
            rows = connection.execute("SELECT sequence,body,receipt FROM handoffs WHERE sequence>? ORDER BY sequence LIMIT ?",
                                      (after, limit + 1))
            result = {"outcome": "received", "messages": [], "nextCursor": after, "hasMore": False}
            for sequence, body, receipt in rows:
                if len(result["messages"]) == limit:
                    result["hasMore"] = True
                    break
                entry = {"cursor": sequence, "bodyBase64": b64encode(body), "receipt": strict_json(receipt.encode("ascii"))}
                candidate = {**result, "messages": [*result["messages"], entry], "nextCursor": sequence}
                if len(json_bytes(candidate)) + 1 > byte_limit:
                    require(result["messages"], "too_large")
                    result["hasMore"] = True
                    break
                result = candidate
            connection.commit()
            return result
        finally:
            connection.close()

    def acknowledge(self, request):
        object_fields(request, {"source", "id", "bodySha256"})
        require(valid_uri(request["source"]) and valid_identifier(request["id"]))
        require(type(request["bodySha256"]) is str and re.fullmatch(r"[0-9a-f]{64}", request["bodySha256"]))
        identity = request["source"], request["id"]
        with self.lock:
            connection = self.connect()
            try:
                connection.execute("BEGIN IMMEDIATE")
                now = int(time.time())
                connection.execute("DELETE FROM acknowledgments WHERE retain_until <= ?", (now,))
                previous = connection.execute("SELECT digest,acknowledged_at,retain_until FROM acknowledgments WHERE source=? AND id=?", identity).fetchone()
                if previous is not None:
                    require(previous[0] == request["bodySha256"], "conflict")
                    acknowledged_at, retain_until = previous[1:]
                    duplicate = True
                else:
                    pending = connection.execute("SELECT digest,expires_at FROM handoffs WHERE source=? AND id=?", identity).fetchone()
                    if pending is None:
                        raise LocalRefusal("not_found")
                    require(pending[0] == request["bodySha256"], "conflict")
                    count = connection.execute("SELECT count(*) FROM acknowledgments").fetchone()[0]
                    require(count < self.config["limits"]["acknowledgments"], "capacity")
                    acknowledged_at, retain_until = now, max(now + ACK_RETENTION_SECONDS, pending[1])
                    connection.execute("INSERT INTO acknowledgments VALUES (?,?,?,?,?)",
                                       (*identity, request["bodySha256"], acknowledged_at, retain_until))
                    connection.execute("DELETE FROM handoffs WHERE source=? AND id=? AND digest=?",
                                       (*identity, request["bodySha256"]))
                    duplicate = False
                connection.commit()
                return {"outcome": "acknowledged", **request, "duplicate": duplicate,
                        "acknowledgedAt": acknowledged_at, "retainUntil": retain_until}
            except Exception:
                connection.rollback()
                raise
            finally:
                connection.close()

    def admit(self, grant):
        object_fields(grant, {"id", "owner", "actor", "recipient", "scope", "notBefore", "expiresAt", "active"})
        require(valid_identifier(grant["id"]) and all(valid_uri(grant[name]) for name in ("owner", "actor", "recipient")))
        require(grant["recipient"] == self.config["recipient"]["actor"] and grant["scope"] == "cayapa:deliver")
        require(safe_integer(grant["notBefore"]) and safe_integer(grant["expiresAt"]) and grant["notBefore"] < grant["expiresAt"])
        require(grant["active"] is True)
        expected = (grant["owner"], grant["actor"], grant["recipient"], grant["scope"], grant["notBefore"], grant["expiresAt"], 1)
        with self.lock:
            connection = self.connect()
            try:
                connection.execute("BEGIN IMMEDIATE")
                now = int(time.time())
                pins = load_pins(self.config)
                require(any(owner == grant["owner"] for owner, key_id in pins), "unauthorized")
                withdrawn = connection.execute("SELECT 1 FROM revoked_admissions WHERE id=?", (grant["id"],)).fetchone()
                require(withdrawn is None, "not_admitted")
                previous = connection.execute("SELECT owner,actor,recipient,scope,not_before,expires_at,active FROM admissions WHERE id=?", (grant["id"],)).fetchone()
                if previous is not None:
                    require(previous == expected, "conflict")
                    duplicate = True
                else:
                    require(grant["expiresAt"] > now, "expired")
                    count = connection.execute("SELECT count(*) FROM admissions").fetchone()[0]
                    require(count < self.config["limits"]["admissions"], "capacity")
                    connection.execute("INSERT INTO admissions VALUES (?,?,?,?,?,?,?,?)", (grant["id"], *expected))
                    duplicate = False
                connection.commit()
                return {"outcome": "admitted", "admissionId": grant["id"], "duplicate": duplicate,
                        "active": grant["notBefore"] <= now < grant["expiresAt"], "expiresAt": grant["expiresAt"]}
            except Exception:
                connection.rollback()
                raise
            finally:
                connection.close()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "CayapaPython"
    sys_version = ""

    def setup(self):
        self.audit_id = secrets.token_hex(12)
        super().setup()

    def log_message(self, format_string, *args):
        return

    def log_error(self, format_string, *args):
        return

    def audit(self, status):
        path = getattr(self, "path", "")
        operation = "message" if path == MESSAGE_PATH else "control" if path in CONTROL_PATHS else "other"
        print(json_bytes({"requestId": self.audit_id, "operation": operation, "status": status}).decode("ascii"),
              file=sys.stderr, flush=True)

    def respond(self, status, value, content_type="application/json", allow=None):
        raw = json_bytes(value)
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        if allow is not None:
            self.send_header("Allow", allow)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)
        self.audit(status)

    def problem(self, refusal):
        self.respond(refusal.status, {
            "type": "about:blank", "title": "Request rejected", "status": refusal.status,
            "coreVersion": "0.3", "profile": "direct/0.3", "outcome": "rejected", "code": refusal.code,
        }, "application/problem+json")

    def send_error(self, code, message=None, explain=None):
        self.respond(code, {"error": "HTTP request refused"})

    def handle_expect_100(self):
        self.problem(Refusal("invalid"))
        return False

    def validated_headers(self, signed):
        require(not self.headers.defects)
        values = {}
        total = 0
        for name, value in self.headers.raw_items():
            trimmed = value.strip(" \t")
            total += len(name.encode("iso-8859-1")) + len(trimmed.encode("iso-8859-1"))
            require(total <= MAX_HEADERS, "too_large")
            lower = name.lower()
            require(re.fullmatch(TOKEN, name) is not None)
            require("\r" not in value and "\n" not in value)
            if lower in PROTECTED_HEADERS:
                require(lower not in values)
                require(trimmed.isascii())
            values[lower] = trimmed
        require(values.get("host") == self.server.authority, "unauthorized" if signed else "invalid")
        if signed:
            require("content-encoding" not in values, "unsupported_media_type")
            require("transfer-encoding" not in values and "trailer" not in values and "expect" not in values)
            require(re.fullmatch(r"[0-9]+", values.get("content-length", "")) is not None)
            require(len(values["content-length"]) <= 16, "too_large")
            require(int(values["content-length"]) <= MAX_BODY, "too_large")
            require(len(values.get("cayapa-delegation", "")) <= 8192, "too_large")
        return values

    def dispatch(self):
        try:
            if self.requestline.split()[1] != self.path:
                self.respond(404, {"error": "Not found"})
                return
            if self.path not in SIGNED_PATHS | {CAPABILITIES_PATH}:
                self.respond(404, {"error": "Not found"})
                return
            allowed = "GET" if self.path == CAPABILITIES_PATH else "POST"
            if self.command != allowed:
                self.respond(405, {"error": "Method not allowed"}, allow=allowed)
                return
            headers = self.validated_headers(self.command == "POST")
            if self.path == CAPABILITIES_PATH:
                self.respond(200, CAPABILITIES)
                return
            delivery = self.path == MESSAGE_PATH
            expected_type = "application/cloudevents+json" if delivery else "application/json"
            require(headers.get("content-type") == expected_type, "unsupported_media_type")
            require(delivery or "cayapa-delegation" not in headers)
            length = int(headers["content-length"])
            raw = self.rfile.read(length)
            require(len(raw) == length)
            if delivery:
                event, expiry = message_body(raw)
                claims, issuer_key_id, key = delegation(headers.get("cayapa-delegation"), self.server.pins, event)
                require(claims["aud"] == self.server.config["recipient"]["actor"], "unauthorized")
                parameters = verify_signature(headers, raw, self.server.config["origin"] + self.path, True, key)
                require(parameters["keyId"] == claims["cnf"]["jwk"]["kid"], "unauthorized")
                check_signature_time(parameters, int(time.time()), claims["exp"])
                status, receipt = self.server.store.accept(raw, event, expiry, claims, issuer_key_id, key,
                                                           parameters, self.server.pins)
            else:
                body, target = control_body(raw, self.path)
                preliminary = parse_signature_input(headers.get("signature-input", ""), False)
                key = self.server.pins.get((body["issuer"], preliminary["keyId"]))
                require(key is not None, "unauthorized")
                parameters = verify_signature(headers, raw, self.server.config["origin"] + self.path, False, key)
                check_signature_time(parameters, int(time.time()))
                status, receipt = self.server.store.revoke(raw, body, target, self.path, key,
                                                           parameters, self.server.pins)
            if self.server.store.consume_fault("message" if delivery else "control"):
                self.close_connection = True
                self.audit("committed_response_dropped")
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                self.connection.close()
                return
            self.respond(status, receipt)
        except Refusal as error:
            self.problem(error)
        except (OSError, sqlite3.Error, ValueError, TypeError):
            self.respond(503, {"error": "Receiver unavailable"})

    do_GET = dispatch
    do_POST = dispatch
    do_PUT = dispatch
    do_DELETE = dispatch
    do_PATCH = dispatch
    do_OPTIONS = dispatch
    do_HEAD = dispatch
    do_TRACE = dispatch
    do_CONNECT = dispatch

    def __getattr__(self, name):
        if name.startswith("do_"):
            return self.dispatch
        raise AttributeError(name)


class BoundedTLSServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    block_on_close = False
    request_queue_size = MAX_CONNECTIONS
    allow_reuse_address = True

    def __init__(self, config, pins, store):
        self.config = config
        self.pins = pins
        self.store = store
        host, port, self.authority = canonical_origin(config["origin"])
        require(type(config.get("listenHost")) is str)
        require(type(config.get("port")) is int and config["port"] == port)
        self.slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.context.options |= ssl.OP_NO_COMPRESSION
        if hasattr(ssl, "OP_NO_EARLY_DATA"):
            self.context.options |= ssl.OP_NO_EARLY_DATA
        self.context.load_cert_chain(absolute_path(config.get("tlsCertificateFile")),
                                     absolute_path(config.get("tlsPrivateKeyFile")))
        super().__init__((config["listenHost"], config["port"]), Handler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        connection = None
        timer = None
        try:
            request.settimeout(REQUEST_SECONDS)
            connection = self.context.wrap_socket(request, server_side=True, do_handshake_on_connect=False)
            timer = threading.Timer(REQUEST_SECONDS, self.expire_connection, (connection,))
            timer.daemon = True
            timer.start()
            connection.do_handshake()
            self.finish_request(connection, client_address)
        except (OSError, ValueError):
            pass
        finally:
            if timer is not None:
                timer.cancel()
            self.shutdown_request(connection if connection is not None else request)
            self.slots.release()

    def expire_connection(self, connection):
        try:
            connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        connection.close()

    def handle_error(self, request, client_address):
        print('{"event":"connection_error"}', file=sys.stderr, flush=True)


def unknown(status=0, code="transport"):
    return {"outcome": "unknown", "httpStatus": status, "code": code}


def validate_response(status, headers, raw, sent_body, path):
    content_types = [value for name, value in headers if name.lower() == "content-type"]
    if len(content_types) != 1:
        return unknown(status, "response")
    try:
        value = strict_json(raw)
        require(type(value) is dict)
        if 400 <= status < 500 and content_types[0] == "application/problem+json":
            code = value.get("code")
            require(type(code) is str and PROBLEM_CODES.get(code) == status)
            require(value.get("type") == "about:blank" and value.get("title") == "Request rejected"
                    and numeric_integer(value.get("status")) and value["status"] == status
                    and value.get("coreVersion") == "0.3" and value.get("profile") == "direct/0.3"
                    and value.get("outcome") == "rejected")
            return {"outcome": "rejected", "httpStatus": status, "code": code}
        require(content_types[0] == "application/json")
        if path == MESSAGE_PATH:
            event, expiry = message_body(sent_body)
            require(status in {200, 201} and value.get("coreVersion") == "0.3"
                    and value.get("profile") == "direct/0.3" and value.get("outcome") == "accepted"
                    and value.get("delivery") == "receiver-custody"
                    and value.get("source") == event["source"] and value.get("id") == event["id"]
                    and value.get("to") == event["cayapato"]
                    and value.get("bodySha256") == hashlib.sha256(sent_body).hexdigest()
                    and numeric_integer(value.get("expiresAt")) and value["expiresAt"] == expiry
                    and numeric_integer(value.get("acceptedAt")) and value["acceptedAt"] < expiry
                    and type(value.get("duplicate")) is bool and value["duplicate"] == (status == 200))
            return {"outcome": "accepted", "httpStatus": status, "receipt": value}
        body, target = control_body(sent_body, path)
        require(status == 200 and value.get("coreVersion") == "0.3" and value.get("outcome") == "revoked"
                and value.get("scope") == "receiver" and value.get("request_id") == body["request_id"]
                and numeric_integer(value.get("effectiveAt")) and type(value.get("duplicate")) is bool)
        return {"outcome": "revoked", "httpStatus": status, "receipt": value}
    except (Refusal, ValueError, TypeError, OverflowError):
        return unknown(status, "response")


def native_request(config, request):
    require(type(request) is dict)
    allowed = {"endpoint", "bodyBase64", "delegation", "keyId", "privateKeyFile", "nonce", "created", "expires"}
    require(not (set(request) - allowed) and {"endpoint", "bodyBase64", "keyId", "privateKeyFile"} <= set(request))
    origin, host, port, authority, path = endpoint_parts(request["endpoint"])
    raw = b64decode(request["bodyBase64"])
    require(valid_uri(request["keyId"]))
    private_key = serialization.load_pem_private_key(read_file(absolute_path(request["privateKeyFile"]), 8192), None)
    require(isinstance(private_key, Ed25519PrivateKey))
    delivery = path == MESSAGE_PATH
    token = request.get("delegation")
    if delivery:
        require(type(token) is str and token.isascii() and len(token) <= 8192 and "\r" not in token and "\n" not in token)
    else:
        require("delegation" not in request)
    created = request.get("created", int(time.time()))
    expires = request.get("expires", created + 60 if safe_integer(created) else 0)
    if "expires" not in request and delivery:
        parts = token.split(".")
        require(len(parts) == 3)
        claims = strict_json(url64decode(parts[1]), strict_integers=True)
        require(type(claims) is dict and safe_integer(claims.get("exp")))
        expires = min(expires, claims["exp"])
    nonce = request.get("nonce", secrets.token_hex(16))
    require(safe_integer(created) and safe_integer(expires))
    require(type(nonce) is str and re.fullmatch(r"[0-9a-f]{32}", nonce))
    content_type = "application/cloudevents+json" if delivery else "application/json"
    digest = "sha-256=:" + b64encode(hashlib.sha256(raw).digest()) + ":"
    signature_input = "sig1=" + signature_parameters(delivery, created, expires, nonce, request["keyId"])
    signature = private_key.sign(signature_base(request["endpoint"], content_type, digest, signature_input, token))
    headers = {"Host": authority, "Content-Type": content_type, "Content-Length": str(len(raw)),
               "Content-Digest": digest, "Signature-Input": signature_input,
               "Signature": "sig1=:" + b64encode(signature) + ":", "Connection": "close"}
    if delivery:
        headers["Cayapa-Delegation"] = token
    context = ssl.create_default_context(cafile=config["clientCaFile"])
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    if hasattr(ssl, "OP_NO_EARLY_DATA"):
        context.options |= ssl.OP_NO_EARLY_DATA
    result_queue = queue.Queue(maxsize=1)

    def exchange():
        connection = http.client.HTTPSConnection(host, port, timeout=REQUEST_SECONDS, context=context)
        try:
            connection.request("POST", path, body=raw, headers=headers)
            response = connection.getresponse()
            result_body = response.read(MAX_RESPONSE + 1)
            if len(result_body) > MAX_RESPONSE:
                result = unknown(response.status, "response")
            else:
                result = validate_response(response.status, response.getheaders(), result_body, raw, path)
            result_queue.put_nowait(result)
        except (OSError, http.client.HTTPException, ValueError, Refusal):
            result_queue.put_nowait(unknown())
        finally:
            connection.close()

    worker = threading.Thread(target=exchange, daemon=True)
    worker.start()
    try:
        return result_queue.get(timeout=REQUEST_SECONDS)
    except queue.Empty:
        return unknown()


def inspect_store(config):
    require(os.path.isfile(config["statePath"]))
    connection = sqlite3.connect(config["statePath"], timeout=5, isolation_level=None)
    connection.execute("PRAGMA query_only=ON")
    try:
        connection.execute("BEGIN")
        migrated = connection.execute("SELECT 1 FROM metadata WHERE name='local_custody_schema'").fetchone()
        table = "handoffs" if migrated is not None else "messages"
        messages = [{"bodyBase64": b64encode(body), "receipt": strict_json(receipt.encode("ascii"))}
                    for body, receipt in connection.execute("SELECT body,receipt FROM " + table)]
        revoked_delegations = [{"issuer": issuer, "jti": jti} for issuer, jti in
                               connection.execute("SELECT issuer,jti FROM revoked_delegations")]
        revoked_admissions = [row[0] for row in connection.execute("SELECT id FROM revoked_admissions")]
        connection.commit()
        return {"messages": messages, "revokedDelegations": revoked_delegations, "revokedAdmissions": revoked_admissions}
    finally:
        connection.close()


def local_request(config, command, raw):
    try:
        require(len(raw) <= 196608, "too_large")
        request = strict_json(raw)
    except Refusal as error:
        return {"outcome": "rejected", "code": error.code}
    store = Store(config)
    operation = {"receive": store.receive, "ack": store.acknowledge, "admit": store.admit}[command]
    try:
        return operation(request)
    except Refusal as error:
        return {"outcome": "rejected", "code": error.code}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("serve", "request", "inspect", "receive", "ack", "admit"))
    parser.add_argument("--config", required=True)
    arguments = parser.parse_args()
    os.umask(0o077)
    try:
        config = load_config(arguments.config)
        if arguments.command == "serve":
            pins = load_pins(config)
            store = Store(config)
            server = BoundedTLSServer(config, pins, store)
            print('{"ready":true}', flush=True)
            try:
                server.serve_forever(poll_interval=0.2)
            finally:
                server.server_close()
            return 0
        if arguments.command == "inspect":
            print(json_bytes(inspect_store(config)).decode("ascii"))
            return 0
        raw = sys.stdin.buffer.read(196609)
        if arguments.command in {"receive", "ack", "admit"}:
            result = local_request(config, arguments.command, raw)
            print(json_bytes(result).decode("ascii"))
            return 1 if result["outcome"] == "rejected" else 0
        require(len(raw) <= 196608)
        result = native_request(config, strict_json(raw))
        print(json_bytes(result).decode("ascii"))
        return 0 if result["outcome"] in {"accepted", "revoked"} else 1 if result["outcome"] == "rejected" else 2
    except KeyboardInterrupt:
        return 0
    except Refusal as error:
        if arguments.command in {"receive", "ack", "admit"}:
            print('{"outcome":"unknown","code":"configuration_or_storage"}')
        elif arguments.command == "request":
            print(json_bytes(unknown(0, "configuration")).decode("ascii"))
        else:
            print('{"error":"configuration_or_storage"}', file=sys.stderr, flush=True)
        return 2
    except (OSError, sqlite3.Error, ValueError, TypeError, KeyError):
        if arguments.command == "request":
            print(json_bytes(unknown(0, "configuration")).decode("ascii"))
        elif arguments.command in {"receive", "ack", "admit"}:
            print('{"outcome":"unknown","code":"configuration_or_storage"}')
        else:
            print('{"error":"configuration_or_storage"}', file=sys.stderr, flush=True)
        return 2


if __name__ == "__main__":
    sys.exit(main())
