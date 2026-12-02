import argparse
import base64
import contextlib
import datetime
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import queue
import re
import secrets
import signal
import sqlite3
import ssl
import stat
import sys
import tempfile
import threading
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from . import operator as wire
from ._process import ProcessFailure, bounded_run


MAX_INPUT = 1048576
MAX_OUTBOX = 4096
MAX_PEERS = 64
PACKAGE = Path(__file__).resolve().parent


class LocalError(Exception):
    pass


def need(value, code="invalid"):
    if not value:
        raise LocalError(code)


def fields(value, required, optional=()):
    need(type(value) is dict and set(required) <= set(value) <= set(required) | set(optional))


def encode(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii")


def path_value(value):
    need(type(value) is str and Path(value).is_absolute())
    return Path(value)


def read(path, bound=MAX_INPUT, private=False):
    path = Path(path)
    need(not path.is_symlink(), "unsafe_file")
    if private:
        mode = path.stat()
        need(stat.S_ISREG(mode.st_mode) and not stat.S_IMODE(mode.st_mode) & 0o077, "unsafe_file")
    with path.open("rb") as stream:
        raw = stream.read(bound + 1)
    need(len(raw) <= bound, "too_large")
    return raw


def document(path, private=True):
    return wire.strict_json(read(path, private=private))


def write(path, raw, replace=False):
    path = Path(path)
    need(replace or not path.exists(), "conflict")
    descriptor, name = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            os.replace(name, path)
        else:
            os.link(name, path)
            os.unlink(name)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def save(path, value, replace=False):
    write(path, encode(value) + b"\n", replace)


def url64(raw):
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def public_jwk(key):
    return {"crv": "Ed25519", "kty": "OKP", "x": url64(key.public_bytes_raw())}


def thumbprint(jwk):
    fields(jwk, ("crv", "kty", "x"))
    need(jwk["crv"] == "Ed25519" and jwk["kty"] == "OKP")
    raw = wire.url64decode(jwk["x"])
    need(len(raw) == 32 and url64(raw) == jwk["x"])
    return url64(hashlib.sha256(encode({name: jwk[name] for name in ("crv", "kty", "x")})).digest())


def public_key(path):
    key = serialization.load_pem_public_key(read(path, 8192))
    need(isinstance(key, Ed25519PublicKey))
    return key


def private_key(path):
    key = serialization.load_pem_private_key(read(path, 8192, private=True), None)
    need(isinstance(key, Ed25519PrivateKey))
    return key


def key_pair(private_path, public_path):
    key = Ed25519PrivateKey.generate()
    write(private_path, key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    write(public_path, key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))


@contextlib.contextmanager
def lock(home, name):
    descriptor = os.open(home / name, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise LocalError("busy") from None
        yield descriptor
    finally:
        os.close(descriptor)


def load_host(home):
    need(home.is_absolute() and home.is_dir() and not home.is_symlink(), "configuration")
    need(not stat.S_IMODE(home.stat().st_mode) & 0o077, "unsafe_file")
    host = document(home / "host.json")
    need(host.get("format") == "cayapa-direct-host/1", "configuration")
    return host


def owner_authority(host, owner_config):
    need(owner_config is not None, "owner_required")
    owner = document(path_value(owner_config))
    fields(owner, ("owner", "keyId", "privateKeyFile", "publicKeyFile"))
    need(owner["owner"] == host["owner"] and owner["keyId"] == host["ownerKeyId"], "owner_required")
    key = private_key(path_value(owner["privateKeyFile"]))
    need(key.public_key().public_bytes_raw() == public_key(host["ownerPublicKeyFile"]).public_bytes_raw(), "owner_required")
    return owner, key


def initialize(home, value, owner_config=None):
    required = ("owner", "actor", "ownerKeyId", "actorKeyId", "origin", "tlsCertificateFile", "tlsPrivateKeyFile", "clientCaFile")
    fields(value, required + (("ownerDirectory",) if owner_config is None else ()), ("listenHost",))
    need(home.is_absolute(), "configuration")
    home = home.resolve()
    need(not home.exists(), "conflict")
    for name in ("owner", "actor", "ownerKeyId", "actorKeyId"):
        need(wire.valid_uri(value[name]))
    need(value["ownerKeyId"] != value["actorKeyId"])
    domain, port, authority = wire.canonical_origin(value["origin"])
    if owner_config is None:
        owner_dir = path_value(value["ownerDirectory"]).resolve()
        need(not owner_dir.exists() and not owner_dir.is_relative_to(home) and not home.is_relative_to(owner_dir), "owner_separation")
        owner = None
        owner_public = None
    else:
        owner_path = path_value(owner_config)
        owner = document(owner_path)
        fields(owner, ("owner", "keyId", "privateKeyFile", "publicKeyFile"))
        need(owner["owner"] == value["owner"] and owner["keyId"] == value["ownerKeyId"], "owner_required")
        owner_dir = owner_path.resolve().parent
        private_path, public_path = path_value(owner["privateKeyFile"]), path_value(owner["publicKeyFile"])
        journal_path = private_path.resolve().parent / "delegations.sqlite"
        need(not owner_dir.is_relative_to(home) and not home.is_relative_to(owner_dir)
             and not private_path.resolve().is_relative_to(home) and not public_path.resolve().is_relative_to(home)
             and not journal_path.is_relative_to(home), "owner_separation")
        owner_key, owner_public = private_key(private_path), public_key(public_path)
        need(owner_key.public_key().public_bytes_raw() == owner_public.public_bytes_raw(), "owner_required")
    for name in ("tlsCertificateFile", "tlsPrivateKeyFile", "clientCaFile"):
        path_value(value[name])
        read(value[name], private=name == "tlsPrivateKeyFile")
    home.mkdir(parents=True, mode=0o700)
    (home / "delegations").mkdir(mode=0o700)
    (home / "pins").mkdir(mode=0o700)
    if owner is None:
        owner_dir.mkdir(parents=True, mode=0o700)
        key_pair(owner_dir / "private.pem", owner_dir / "public.pem")
        owner = {"owner": value["owner"], "keyId": value["ownerKeyId"], "privateKeyFile": str(owner_dir / "private.pem"), "publicKeyFile": str(owner_dir / "public.pem")}
        save(owner_dir / "owner.json", owner)
        owner_public = public_key(owner_dir / "public.pem")
    key_pair(home / "actor-private.pem", home / "actor-public.pem")
    write(home / "owner-public.pem", owner_public.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
    config = {"origin": value["origin"], "listenHost": value.get("listenHost", "127.0.0.1"), "port": port,
              **{name: value[name] for name in ("tlsCertificateFile", "tlsPrivateKeyFile", "clientCaFile")},
              "statePath": str(home / "receiver.sqlite"), "recipient": {"actor": value["actor"], "owner": value["owner"]},
              "trustedOwners": [{"owner": value["owner"], "keyId": value["ownerKeyId"], "publicKeyFile": str(home / "owner-public.pem")}],
              "admissions": [], "limits": {"messages": 4096, "nonces": 4096, "controls": 4096}}
    save(home / "receiver.json", config)
    host = {"format": "cayapa-direct-host/1", **{name: value[name] for name in ("owner", "actor", "ownerKeyId", "actorKeyId", "origin")},
            "ownerPublicKeyFile": str(home / "owner-public.pem"), "actorPublicKeyFile": str(home / "actor-public.pem"),
            "actorPrivateKeyFile": str(home / "actor-private.pem"), "peers": {}}
    save(home / "host.json", host)
    with outbox(home):
        pass
    return {"outcome": "initialized", "owner": host["owner"], "actor": host["actor"], "origin": host["origin"]}


def introduction(host):
    jwk = public_jwk(public_key(host["ownerPublicKeyFile"]))
    return {"format": "cayapa-local-contact/1", **{name: host[name] for name in ("owner", "actor", "ownerKeyId", "origin")}, "ownerJwk": jwk, "ownerThumbprint": thumbprint(jwk)}


def trust(home, host, value):
    fields(value, ("contactFile", "expectedOwner", "expectedActor", "expectedOrigin", "ownerThumbprint"))
    contact = document(path_value(value["contactFile"]), private=False)
    fields(contact, ("format", "owner", "actor", "ownerKeyId", "origin", "ownerJwk", "ownerThumbprint"))
    need(contact["format"] == "cayapa-local-contact/1")
    for name in ("owner", "actor", "ownerKeyId"):
        need(wire.valid_uri(contact[name]))
    wire.canonical_origin(contact["origin"])
    need(all(contact[name] == value[expected] for name, expected in (("owner", "expectedOwner"), ("actor", "expectedActor"), ("origin", "expectedOrigin"))), "introduction_mismatch")
    need(thumbprint(contact["ownerJwk"]) == contact["ownerThumbprint"] == value["ownerThumbprint"], "introduction_mismatch")
    need(contact["actor"] != host["actor"], "conflict")
    existing = host["peers"].get(contact["actor"])
    need(existing is None or existing == contact, "conflict")
    need(existing is not None or len(host["peers"]) < MAX_PEERS, "capacity")
    config = document(home / "receiver.json")
    pinned = next((pin for pin in config["trustedOwners"] if pin["owner"] == contact["owner"]), None)
    if pinned:
        need(pinned["keyId"] == contact["ownerKeyId"] and thumbprint(public_jwk(public_key(pinned["publicKeyFile"]))) == contact["ownerThumbprint"], "conflict")
    with lock(home, "server.lock"):
        if not pinned:
            pin_path = home / "pins" / (hashlib.sha256(contact["owner"].encode()).hexdigest() + ".pem")
            raw = wire.url64decode(contact["ownerJwk"]["x"])
            pem = Ed25519PublicKey.from_public_bytes(raw).public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
            if pin_path.exists():
                need(read(pin_path) == pem, "conflict")
            else:
                write(pin_path, pem)
            config["trustedOwners"].append({"owner": contact["owner"], "keyId": contact["ownerKeyId"], "publicKeyFile": str(pin_path)})
            save(home / "receiver.json", config, replace=True)
        host["peers"][contact["actor"]] = contact
        save(home / "host.json", host, replace=True)
    return {"outcome": "trusted", "actor": contact["actor"], "ownerThumbprint": contact["ownerThumbprint"], "admissionGranted": False, "duplicate": existing is not None}


def peer(host, actor):
    need(type(actor) is str and actor in host["peers"], "unknown_peer")
    return host["peers"][actor]


def delegation_path(home, actor):
    return home / "delegations" / (hashlib.sha256(actor.encode()).hexdigest() + ".jwt")


def delegate(home, host, owner, key, value):
    fields(value, ("peer",), ("lifetimeSeconds", "id"))
    remote = peer(host, value["peer"])
    lifetime = value.get("lifetimeSeconds", 900)
    need(type(lifetime) is int and 1 <= lifetime <= 900)
    identifier = value.get("id", secrets.token_hex(16))
    need(wire.valid_identifier(identifier))
    actor_key = public_key(host["actorPublicKeyFile"])
    config = document(home / "receiver.json")
    need(all(actor_key.public_bytes_raw() != public_key(pin["publicKeyFile"]).public_bytes_raw() for pin in config["trustedOwners"]), "key_separation")
    issued_path = path_value(owner["privateKeyFile"]).resolve().parent / "delegations.sqlite"
    need(not issued_path.is_relative_to(home.resolve()), "owner_separation")
    need(not stat.S_IMODE(issued_path.parent.stat().st_mode) & 0o022, "unsafe_file")
    descriptor = os.open(issued_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        metadata = os.fstat(descriptor)
        need(stat.S_ISREG(metadata.st_mode) and not stat.S_IMODE(metadata.st_mode) & 0o077, "unsafe_file")
    finally:
        os.close(descriptor)
    connection = sqlite3.connect(issued_path, timeout=5, isolation_level=None)
    try:
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("CREATE TABLE IF NOT EXISTS issued (issuer TEXT NOT NULL,id TEXT NOT NULL,intent BLOB NOT NULL,token TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(issuer,id))")
        connection.execute("BEGIN IMMEDIATE")
        intent = encode({"issuer": owner["owner"], "ownerKeyId": owner["keyId"], "source": host["actor"],
                         "recipient": remote["actor"], "lifetime": lifetime, "keyId": host["actorKeyId"], "jwk": public_jwk(actor_key)})
        previous = connection.execute("SELECT intent,token,expires_at FROM issued WHERE issuer=? AND id=?", (owner["owner"], identifier)).fetchone()
        if previous:
            need(previous[0] == intent, "conflict")
            token, expires_at = previous[1], previous[2]
            need(expires_at > int(time.time()), "expired")
        else:
            need(connection.execute("SELECT count(*) FROM issued").fetchone()[0] < MAX_OUTBOX, "capacity")
            now = int(time.time())
            expires_at = now + lifetime
            jwk = {**public_jwk(actor_key), "kid": host["actorKeyId"]}
            header = {"typ": "cayapa-delegation+jwt", "alg": "Ed25519", "kid": owner["keyId"]}
            claims = {"iss": owner["owner"], "sub": host["actor"], "aud": remote["actor"], "iat": now, "nbf": now, "exp": expires_at,
                      "jti": identifier, "scope": "cayapa:deliver", "cnf": {"jwk": jwk}}
            unsigned = url64(encode(header)) + "." + url64(encode(claims))
            token = unsigned + "." + url64(key.sign(unsigned.encode("ascii")))
            connection.execute("INSERT INTO issued VALUES (?,?,?,?,?)", (owner["owner"], identifier, intent, token, expires_at))
        connection.commit()
    finally:
        connection.close()
    write(delegation_path(home, remote["actor"]), token.encode("ascii"), replace=True)
    return {"outcome": "delegated", "id": identifier, "recipient": remote["actor"], "expiresAt": expires_at, "duplicate": previous is not None}


@contextlib.contextmanager
def outbox(home):
    connection = sqlite3.connect(home / "outbox.sqlite", timeout=5, isolation_level=None)
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("CREATE TABLE IF NOT EXISTS intents (kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,endpoint TEXT NOT NULL,peer TEXT NOT NULL,digest TEXT NOT NULL,expiry INTEGER,attempts INTEGER NOT NULL DEFAULT 0,uncertain INTEGER NOT NULL DEFAULT 0,receipt TEXT,last_result TEXT,PRIMARY KEY(kind,id))")
        connection.execute("CREATE TABLE IF NOT EXISTS rejected_drafts (id TEXT PRIMARY KEY)")
        connection.execute("CREATE TABLE IF NOT EXISTS reviewable_text (id TEXT PRIMARY KEY)")
        connection.execute("CREATE TABLE IF NOT EXISTS admission_reviews (id TEXT PRIMARY KEY, grant_json BLOB NOT NULL, status TEXT NOT NULL)")
        yield connection
    finally:
        connection.close()


def retain(home, kind, identifier, raw, endpoint, actor, expiry=None):
    with outbox(home) as connection:
        connection.execute("BEGIN IMMEDIATE")
        previous = connection.execute("SELECT * FROM intents WHERE kind=? AND id=?", (kind, identifier)).fetchone()
        if previous:
            need(previous["body"] == raw and previous["endpoint"] == endpoint and previous["peer"] == actor, "conflict")
        else:
            need(connection.execute("SELECT count(*) FROM intents").fetchone()[0] < MAX_OUTBOX, "capacity")
            connection.execute("INSERT INTO intents (kind,id,body,endpoint,peer,digest,expiry) VALUES (?,?,?,?,?,?,?)",
                               (kind, identifier, raw, endpoint, actor, hashlib.sha256(raw).hexdigest(), expiry))
        connection.commit()
    return status(home, kind, identifier)


def prepare(home, host, value):
    fields(value, ("peer", "id", "mediaType", "payloadFile", "expiresAt"))
    payload = read(path_value(value["payloadFile"]), wire.MAX_PAYLOAD)
    return prepare_bytes(home,host,value,payload)


def prepare_bytes(home,host,value,payload):
    remote = peer(host,value["peer"])
    need(wire.valid_identifier(value["id"]) and len(payload)<=wire.MAX_PAYLOAD)
    body = {"specversion": "1.0", "type": "dev.cayapa.message", "source": host["actor"], "id": value["id"],
            "datacontenttype": value["mediaType"], "data_base64": wire.b64encode(payload), "cayapaowner": host["owner"],
            "cayapato": remote["actor"], "cayapaprofile": "direct/0.3", "cayapaexpires": value["expiresAt"]}
    raw = encode(body)
    envelope, expiry = wire.message_body(raw)
    need(int(time.time()) < expiry <= int(time.time()) + 86400, "expired")
    return retain(home, "message", value["id"], raw, remote["origin"] + wire.MESSAGE_PATH, remote["actor"], expiry)


def incoming_exchanges(home, host, after):
    config = document(home / "receiver.json")
    need(config["recipient"] == {"actor":host["actor"],"owner":host["owner"]}, "configuration")
    database = path_value(config["statePath"])
    if not database.exists():
        return {"items": [], "next": None}
    need(not database.is_symlink(), "unsafe_file")
    with contextlib.closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, isolation_level=None)) as connection:
        connection.execute("BEGIN")
        recipient = connection.execute("SELECT value FROM metadata WHERE name='recipient'").fetchone()
        need(recipient and json.loads(recipient[0]) == {"actor":host["actor"], "owner":host["owner"]}, "configuration")
        rows = connection.execute(
            "SELECT sequence,source,id,digest,expires_at FROM handoffs WHERE sequence>? ORDER BY sequence LIMIT 51",
            (after,)).fetchall()
    items = []
    for _, source, identifier, digest, expiry in rows[:50]:
        contact = host["peers"].get(source,{})
        items.append({"id":identifier,"profile":"direct/0.3","actor":source,"owner":contact.get("owner"),
                      "peerAddress":contact.get("origin"),"operator":host["origin"],"audience":[host["actor"]],
                      "bodySha256":digest,"expiresAt":expiry,"delivery":"receiver-custody"})
    return {"items":items,"next":rows[49][0] if len(rows)>50 else None}


def exchanges(home, host, value):
    fields(value, (), ("after", "pending","receivedAfter"))
    received_after = value.get("receivedAfter",0)
    need(type(received_after) is int and 0 <= received_after <= 2**53 - 1)
    after = value.get("after", 0)
    pending = value.get("pending", False)
    need(type(after) is int and 0 <= after <= 2**53 - 1 and type(pending) is bool)
    with outbox(home) as connection:
        rows = connection.execute(
            """SELECT i.rowid,i.id,peer,endpoint,attempts,uncertain,expiry,digest,r.id AS rejected,
                      json_extract(receipt,'$.outcome') AS custody,
                      json_extract(last_result,'$.outcome') AS last_outcome
               FROM intents i LEFT JOIN rejected_drafts r ON r.id=i.id WHERE kind='message' AND i.rowid>? AND (?=0 OR (attempts=0 AND r.id IS NULL))
               ORDER BY i.rowid LIMIT 51""",
            (after, pending),
        ).fetchall()
    items = [
        {
            "id": row["id"],
            "profile": "direct/0.3",
            "actor": host["actor"],
            "owner": host["owner"],
            "bodySha256": row["digest"],
            "review": "rejected" if row["rejected"] else "attempted" if row["attempts"] else "pending",
            "audience": [row["peer"]],
            "peerAddress": row["endpoint"],
            "attempts": row["attempts"],
            "expiresAt": row["expiry"],
            "outcome": row["custody"] or ("unknown" if row["uncertain"] else row["last_outcome"] or "prepared"),
        }
        for row in rows[:50]
    ]
    return {"items": items, "next": rows[49]["rowid"] if len(rows) > 50 else None,
            "received":{"items":[],"next":None} if pending else incoming_exchanges(home,host,received_after)}


def review_intent(home, host, value):
    fields(value, ("id",))
    with outbox(home) as connection:
        row = connection.execute("SELECT i.* FROM intents i JOIN reviewable_text t ON t.id=i.id WHERE i.kind='message' AND i.id=?", (value["id"],)).fetchone()
        need(row is not None and row["expiry"] > int(time.time()), "not_found")
        rejected = connection.execute("SELECT 1 FROM rejected_drafts WHERE id=?", (value["id"],)).fetchone()
        body = json.loads(row["body"])
        return {"id": row["id"], "profile": "direct/0.3", "actor": host["actor"], "owner": host["owner"],
                "audience": [row["peer"]], "peerAddress": row["endpoint"], "bodySha256": row["digest"],
                "text": wire.b64decode(body["data_base64"]).decode("utf-8"),
                "review": "rejected" if rejected else "attempted" if row["attempts"] else "pending",
                "expiresAt": row["expiry"], "outcome": status(home, "message", row["id"])["outcome"]}


def status(home, kind, identifier):
    need(kind in {"message", "control"} and wire.valid_identifier(identifier))
    with outbox(home) as connection:
        row = connection.execute("SELECT * FROM intents WHERE kind=? AND id=?", (kind, identifier)).fetchone()
    need(row is not None, "not_found")
    receipt = json.loads(row["receipt"]) if row["receipt"] else None
    last = json.loads(row["last_result"]) if row["last_result"] else None
    outcome = receipt["outcome"] if receipt else "unknown" if row["uncertain"] else last["outcome"] if last else "prepared"
    result = {"outcome": outcome, "kind": kind, "id": identifier, "attempts": row["attempts"], "bodySha256": row["digest"], "expiresAt": row["expiry"], "uncertain": bool(row["uncertain"])}
    if last:
        result["lastAttempt"] = {name: last[name] for name in ("outcome", "httpStatus", "code") if name in last}
    if receipt:
        result["receipt"] = receipt
    return result


def local_operator(home, command, value):
    request = encode(value)
    need(len(request) <= MAX_INPUT, "too_large")
    try:
        result = bounded_run([sys.executable, str(PACKAGE / "operator.py"), command, "--config", str(home / "receiver.json")],
                             input=request, timeout=15, max_output=MAX_INPUT + 1)
        need(len(result.stdout) <= MAX_INPUT + 1, "too_large")
        output = wire.strict_json(result.stdout)
        need(type(output) is dict and result.returncode in {0, 1, 2}, "operator_failure")
        return output
    except (ProcessFailure, ValueError, LocalError, wire.Refusal, OSError):
        return {"outcome": "unknown", "httpStatus": 0, "code": "transport"}


def dispatch(home, host, kind, identifier, owner=None, review=None):
    with lock(home, "outbox.lock"):
        with outbox(home) as connection:
            row = connection.execute("SELECT * FROM intents WHERE kind=? AND id=?", (kind, identifier)).fetchone()
            need(row is not None, "not_found")
            if kind == "message":
                rejected = connection.execute("SELECT id FROM rejected_drafts WHERE id=?", (identifier,)).fetchone()
                if review:
                    need(
                        review["actor"] == host["actor"]
                        and review["audience"] == [row["peer"]]
                        and review["bodySha256"] == row["digest"],
                        "conflict",
                    )
                    if review["decision"] == "reject":
                        need(row["attempts"] == 0, "conflict")
                        connection.execute("INSERT OR IGNORE INTO rejected_drafts VALUES(?)", (identifier,))
                        return {"id": identifier, "review": "rejected", "outcome": "prepared", "attempts": 0}
                    need(review["decision"] == "approve")
                need(not rejected, "draft_rejected")
                if review and row["attempts"]:
                    return status(home, kind, identifier)
            if row["expiry"] is not None and row["expiry"] <= int(time.time()):
                value = status(home, kind, identifier)
                value["retryStopped"] = "expired"
                return value
            request = {"endpoint": row["endpoint"], "bodyBase64": wire.b64encode(row["body"])}
            if kind == "message":
                request.update({"keyId": host["actorKeyId"], "privateKeyFile": host["actorPrivateKeyFile"],
                                "delegation": read(delegation_path(home, row["peer"]), 8192, private=True).decode("ascii")})
            else:
                need(owner is not None, "owner_required")
                request.update({"keyId": owner["keyId"], "privateKeyFile": owner["privateKeyFile"]})
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("UPDATE intents SET attempts=attempts+1,uncertain=CASE WHEN receipt IS NULL THEN 1 ELSE uncertain END WHERE kind=? AND id=?", (kind, identifier))
            connection.commit()
        result = local_operator(home, "request", request)
        with outbox(home) as connection:
            connection.execute("BEGIN IMMEDIATE")
            if result.get("outcome") in {"accepted", "revoked"}:
                connection.execute("UPDATE intents SET receipt=?,uncertain=0,last_result=? WHERE kind=? AND id=?", (encode(result["receipt"]).decode(), encode(result).decode(), kind, identifier))
            else:
                uncertain = bool(row["uncertain"]) or result.get("outcome") != "rejected"
                connection.execute("UPDATE intents SET uncertain=?,last_result=? WHERE kind=? AND id=?", (int(uncertain and row["receipt"] is None), encode(result).decode(), kind, identifier))
            connection.commit()
        return status(home, kind, identifier)


def admit(home, host, value):
    fields(value, ("peer", "id", "notBefore", "expiresAt"))
    remote = peer(host, value["peer"])
    return local_operator(home, "admit", {"id": value["id"], "owner": remote["owner"], "actor": remote["actor"],
                                         "recipient": host["actor"], "scope": "cayapa:deliver", "notBefore": value["notBefore"], "expiresAt": value["expiresAt"], "active": True})


def admission_review(home, host, grant, status):
    remote = peer(host, grant["peer"])
    return {"id": grant["id"], "profile": "direct/0.3", "actor": host["actor"], "owner": host["owner"],
            "peer": remote["actor"], "peerOwner": remote["owner"], "peerAddress": remote["origin"],
            "audience": [host["actor"]], "scope": "cayapa:deliver", "notBefore": grant["notBefore"],
            "expiresAt": grant["expiresAt"], "review": status,
            "digest": hashlib.sha256(encode([host["actor"], remote["owner"], remote["origin"], grant["peer"],
                                            grant["id"], grant["notBefore"], grant["expiresAt"]])).hexdigest()}


def stage_admission(home, host, value):
    fields(value, ("id", "peer", "notBefore", "expiresAt"))
    need(wire.valid_identifier(value["id"]) and wire.safe_integer(value["notBefore"]) and
         wire.safe_integer(value["expiresAt"]) and value["notBefore"] < value["expiresAt"] and
         value["expiresAt"] > int(time.time()))
    review = admission_review(home, host, value, "pending")
    raw = encode({field: value[field] for field in ("id", "peer", "notBefore", "expiresAt")})
    with outbox(home) as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute("SELECT * FROM admission_reviews WHERE id=?", (value["id"],)).fetchone()
        if row:
            need(row["grant_json"] == raw, "conflict")
            review["review"] = row["status"]
        else:
            need(connection.execute("SELECT count(*) FROM admission_reviews").fetchone()[0] < MAX_OUTBOX, "capacity")
            connection.execute("INSERT INTO admission_reviews VALUES(?,?,'pending')", (value["id"], raw))
        connection.commit()
    return review


def pending_admissions(home, host, after):
    need(type(after) is int and 0 <= after <= 2**53 - 1)
    with outbox(home) as connection:
        rows = connection.execute("SELECT rowid,* FROM admission_reviews WHERE status IN ('pending','approving') AND rowid>? ORDER BY rowid LIMIT 51", (after,)).fetchall()
    return {"items": [admission_review(home, host, json.loads(row["grant_json"]), row["status"]) for row in rows[:50]],
            "next": rows[49]["rowid"] if len(rows) > 50 else None}


def decide_admission(home, host, value):
    fields(value, ("id", "actor", "digest", "decision"))
    need(value["decision"] in {"approve", "reject"} and value["actor"] == host["actor"])
    with lock(home, "admin.lock"), outbox(home) as connection:
        row = connection.execute("SELECT * FROM admission_reviews WHERE id=?", (value["id"],)).fetchone()
        need(row is not None, "not_found")
        grant = json.loads(row["grant_json"])
        review = admission_review(home, host, grant, row["status"])
        need(value["digest"] == review["digest"], "conflict")
        if value["decision"] == "reject":
            need(row["status"] in {"pending", "rejected"}, "conflict")
            connection.execute("UPDATE admission_reviews SET status='rejected' WHERE id=?", (value["id"],))
            return {**review, "review": "rejected"}
        need(row["status"] != "rejected", "conflict")
        if row["status"] == "approved":
            return review
        connection.execute("UPDATE admission_reviews SET status='approving' WHERE id=?", (value["id"],))
        result = admit(home, host, grant)
        if result.get("outcome") == "admitted":
            connection.execute("UPDATE admission_reviews SET status='approved' WHERE id=?", (value["id"],))
        elif result.get("outcome") == "rejected" and row["status"] == "pending":
            connection.execute("UPDATE admission_reviews SET status='pending' WHERE id=?", (value["id"],))
        return {**review, **result, "review": {"admitted": "approved", "rejected": row["status"]}.get(result.get("outcome"), "approving")}


def withdraw(home, host, owner, value):
    fields(value, ("peer", "id", "scope", "targetId"))
    need(wire.valid_identifier(value["id"]) and wire.valid_identifier(value["targetId"]) and value["scope"] in {"delegation", "admission"})
    remote = host if value["peer"] == host["actor"] else peer(host, value["peer"])
    path = wire.DELEGATION_PATH if value["scope"] == "delegation" else wire.ADMISSION_PATH
    target = "delegation_jti" if value["scope"] == "delegation" else "admission_id"
    body = {"issuer": owner["owner"], "audience": remote["actor"], target: value["targetId"], "request_id": value["id"]}
    retain(home, "control", value["id"], encode(body), remote["origin"] + path, remote["actor"])
    return dispatch(home, host, "control", value["id"], owner)


def probe(home, host, value):
    fields(value, ("peer",))
    remote = peer(host, value["peer"])
    domain, port, authority = wire.canonical_origin(remote["origin"])
    config = document(home / "receiver.json")
    context = ssl.create_default_context(cafile=config["clientCaFile"])
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    results = queue.Queue(maxsize=1)

    def exchange():
        connection = http.client.HTTPSConnection(domain, port, timeout=10, context=context)
        try:
            connection.request("GET", wire.CAPABILITIES_PATH, headers={"Host": authority})
            response = connection.getresponse()
            raw = response.read(65537)
            content_types = [value for name, value in response.getheaders() if name.lower() == "content-type"]
            need(response.status == 200 and len(raw) <= 65536 and len(content_types) == 1 and content_types[0].split(";", 1)[0] == "application/json", "unsupported")
            capabilities = wire.strict_json(raw)
            need(type(capabilities) is dict and all(type(capabilities.get(name)) is list and all(type(item) is str for item in capabilities[name]) for name in ("profiles", "bindings", "security")), "unsupported")
            need(type(capabilities.get("limits")) is dict, "unsupported")
            need(capabilities.get("coreVersion") == "0.3" and "direct/0.3" in capabilities.get("profiles", [])
                 and "http-message/0.3" in capabilities.get("bindings", []) and "http-signatures/0.3" in capabilities.get("security", []), "unsupported")
            limits = {"maxBodyBytes": 98304, "maxPayloadBytes": 65536, "maxMessageLifetimeSeconds": 86400, "maxDelegationLifetimeSeconds": 900, "maxSignatureLifetimeSeconds": 60}
            need(all(type(capabilities.get("limits", {}).get(name)) is int and capabilities["limits"][name] == expected for name, expected in limits.items()), "unsupported")
            results.put({"outcome": "compatible", "profile": "direct/0.3", "verifiedTls": True})
        except (OSError, ValueError, TypeError, http.client.HTTPException, LocalError, wire.Refusal):
            results.put({"outcome": "unknown", "code": "capabilities"})
        finally:
            connection.close()

    threading.Thread(target=exchange, daemon=True).start()
    try:
        return results.get(timeout=10)
    except queue.Empty:
        return {"outcome": "unknown", "code": "transport"}


def execute(arguments, value):
    home = path_value(arguments.home).resolve()
    command = arguments.command
    if command == "init":
        return initialize(home, value, arguments.owner_config)
    host = load_host(home)
    if command in {"trust", "delegate", "admit", "withdraw", "decide-admission"}:
        owner, key = owner_authority(host, arguments.owner_config)
    if command == "export":
        return introduction(host)
    if command == "trust":
        with lock(home, "admin.lock"):
            host = load_host(home)
            owner_authority(host, arguments.owner_config)
            return trust(home, host, value)
    if command == "delegate":
        with lock(home, "admin.lock"):
            return delegate(home, host, owner, key, value)
    if command == "admit":
        return admit(home, host, value)
    if command == "stage-admission":
        return stage_admission(home, host, value)
    if command == "decide-admission":
        return decide_admission(home, host, value)
    if command == "pending-admissions":
        fields(value, (), ("after",))
        return pending_admissions(home, host, value.get("after", 0))
    if command == "review-intent":
        return review_intent(home, host, value)
    if command == "stage":
        fields(value,("actor","peer","id","expiresAt","text"))
        need(host["actor"]==value["actor"] and type(value["text"]) is str)
        retained = prepare_bytes(home,host,{**value,"mediaType":"text/plain"},value["text"].encode("utf-8"))
        with outbox(home) as connection:
            need(not connection.execute("SELECT id FROM rejected_drafts WHERE id=?",(value["id"],)).fetchone(),"draft_rejected")
            connection.execute("INSERT OR IGNORE INTO reviewable_text VALUES(?)", (value["id"],))
        return {"id":value["id"],"profile":"direct/0.3","actor":host["actor"],"owner":host["owner"],
                "audience":[value["peer"]],"peerAddress":peer(host,value["peer"])["origin"]+wire.MESSAGE_PATH,
                "outcome":retained["outcome"],"review":"attempted" if retained["attempts"] else "pending",
                "bodySha256":retained["bodySha256"],"expiresAt":retained["expiresAt"],"attempts":retained["attempts"]}
    if command == "decide":
        fields(value, ("id", "decision", "actor", "audience", "bodySha256"))
        need(wire.valid_identifier(value["id"]))
        return dispatch(home, host, "message", value["id"], review=value)
    if command == "exchanges":
        return exchanges(home, host, value)
    if command == "prepare":
        return prepare(home, host, value)
    if command in {"send", "status"}:
        fields(value, ("id",), ("kind",) if command == "status" else ())
        return dispatch(home, host, "message", value["id"]) if command == "send" else status(home, value.get("kind", "message"), value["id"])
    if command == "withdraw":
        return withdraw(home, host, owner, value)
    if command in {"receive", "ack"}:
        return local_operator(home, command, value)
    if command == "probe":
        return probe(home, host, value)
    if command == "serve":
        with lock(home, "server.lock") as descriptor:
            os.set_inheritable(descriptor, True)
            os.execv(sys.executable, [sys.executable, str(PACKAGE / "operator.py"), "serve", "--config", str(home / "receiver.json")])
    raise LocalError("invalid")


def run_cli():
    parser = argparse.ArgumentParser(description="Optional local direct/0.3 host; no background scheduling or automatic authority.")
    parser.add_argument(
        "command",
        choices=(
            "init",
            "export",
            "trust",
            "delegate",
            "admit",
            "review-intent",
            "stage-admission",
            "pending-admissions",
            "decide-admission",
            "exchanges",
            "decide",
            "stage",
            "prepare",
            "send",
            "status",
            "receive",
            "ack",
            "withdraw",
            "probe",
            "serve",
        ),
    )
    parser.add_argument("--home", required=True)
    parser.add_argument("--owner-config")
    arguments = parser.parse_args()
    os.umask(0o077)
    try:
        raw = b"{}" if arguments.command in {"export", "serve"} else sys.stdin.buffer.read(MAX_INPUT + 1)
        need(len(raw) <= MAX_INPUT, "too_large")
        value = wire.strict_json(raw)
        need(len(encode(value)) <= MAX_INPUT, "too_large")
        result = execute(arguments, value)
        print(encode(result).decode("ascii"), flush=True)
        return 2 if result.get("outcome") == "unknown" or "retryStopped" in result else 1 if result.get("outcome") == "rejected" else 0
    except (LocalError, wire.Refusal, OSError, ValueError, TypeError, KeyError, sqlite3.Error):
        error = sys.exception()
        code = str(error) if isinstance(error, LocalError) else error.code if isinstance(error, wire.Refusal) else "configuration_or_storage"
        outcome = "rejected" if isinstance(error, (LocalError, wire.Refusal)) else "unknown"
        print(encode({"outcome": outcome, "code": code, "requestId": secrets.token_hex(8)}).decode("ascii"), flush=True)
        return 2


def main():
    previous = signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(143))
    try:
        return run_cli()
    finally:
        signal.signal(signal.SIGTERM, previous)


if __name__ == "__main__":
    raise SystemExit(main())
