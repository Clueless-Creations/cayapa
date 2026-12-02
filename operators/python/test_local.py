import sys

if __name__ == "__main__" and sys.path and sys.path[0] == __file__.rsplit("/", 1)[0]:
    sys.path.pop(0)

import base64
import datetime
import hashlib
import importlib.util
import json
import os
import pathlib
import secrets
import sqlite3
import subprocess
import tempfile
import time
import unittest
from unittest import mock

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey


OPERATOR_PATH = pathlib.Path(__file__).with_name("operator.py")
SPEC = importlib.util.spec_from_file_location("cayapa_python_operator", OPERATOR_PATH)
operator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(operator)


class LocalCustodyContractTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="cayapa-local-contract-")
        self.root = pathlib.Path(self.directory.name)
        self.now = int(time.time())
        self.sender_owner = "urn:test:sender-owner"
        self.sender_actor = "urn:test:sender-actor"
        self.recipient_owner = "urn:test:recipient-owner"
        self.recipient_actor = "urn:test:recipient-actor"
        self.owner_key = Ed25519PrivateKey.generate()
        self.recipient_key = Ed25519PrivateKey.generate()
        self.actor_key = Ed25519PrivateKey.generate()
        self.owner_key_id = "urn:test:sender-owner-key"
        self.recipient_key_id = "urn:test:recipient-owner-key"
        for filename, key in (("sender.pem", self.owner_key), ("recipient.pem", self.recipient_key)):
            (self.root / filename).write_bytes(key.public_key().public_bytes(
                serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        self.grant = {"id": "initial", "owner": self.sender_owner, "actor": self.sender_actor,
                      "recipient": self.recipient_actor, "scope": "cayapa:deliver",
                      "notBefore": self.now - 60, "expiresAt": self.now + 864000, "active": True}
        self.config_path = self.root / "receiver.json"
        self.config_data = {
            "origin": "https://localhost:18443", "statePath": str(self.root / "receiver.sqlite"),
            "clientCaFile": str(self.root / "ca.pem"),
            "recipient": {"actor": self.recipient_actor, "owner": self.recipient_owner},
            "trustedOwners": [
                {"owner": self.sender_owner, "keyId": self.owner_key_id, "publicKeyFile": str(self.root / "sender.pem")},
                {"owner": self.recipient_owner, "keyId": self.recipient_key_id, "publicKeyFile": str(self.root / "recipient.pem")},
            ],
            "admissions": [self.grant], "limits": {"nonces": 64, "messages": 16, "controls": 16},
        }
        self.reconfigure()
        self.store = operator.Store(self.config)
        self.pins = operator.load_pins(self.config)

    def tearDown(self):
        self.directory.cleanup()

    def reconfigure(self, **limits):
        self.config_data["limits"].update(limits)
        self.config_path.write_bytes(operator.json_bytes(self.config_data))
        self.config = operator.load_config(str(self.config_path))

    def accept(self, identifier="message-1", payload=b"opaque", now=None, expires=None):
        current = self.now if now is None else now
        expiry = current + 300 if expires is None else expires
        event = {
            "specversion": "1.0", "type": "dev.cayapa.message", "source": self.sender_actor,
            "id": identifier, "datacontenttype": "application/octet-stream", "data_base64": operator.b64encode(payload),
            "cayapaowner": self.sender_owner, "cayapato": self.recipient_actor,
            "cayapaprofile": "direct/0.3",
            "cayapaexpires": datetime.datetime.fromtimestamp(expiry, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        raw = operator.json_bytes(event)
        event, expiry = operator.message_body(raw)
        claims = {"iss": self.sender_owner, "sub": self.sender_actor, "aud": self.recipient_actor,
                  "scope": "cayapa:deliver", "iat": current, "nbf": current, "exp": current + 300,
                  "jti": "local-test-delegation"}
        parameters = {"created": current, "expires": current + 60, "nonce": secrets.token_hex(16)}
        with mock.patch.object(operator.time, "time", return_value=current):
            status, receipt = self.store.accept(raw, event, expiry, claims, self.owner_key_id,
                                                self.actor_key.public_key(), parameters, self.pins)
        return status, receipt, raw

    def acknowledge(self, receipt, now=None):
        request = {name: receipt[name] for name in ("source", "id", "bodySha256")}
        with mock.patch.object(operator.time, "time", return_value=self.now if now is None else now):
            return self.store.acknowledge(request)

    def command(self, name, request):
        result = subprocess.run([sys.executable, str(OPERATOR_PATH), name, "--config", str(self.config_path)],
                                input=operator.json_bytes(request), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=10, check=False)
        return result.returncode, json.loads(result.stdout), result.stderr

    def assert_refusal(self, code, action):
        with self.assertRaises(operator.Refusal) as caught:
            action()
        self.assertEqual(caught.exception.code, code)

    def test_direct_custody_survives_expiry_and_restart_until_explicit_ack(self):
        status, receipt, body = self.accept(expires=self.now + 1)
        self.assertEqual(status, 201)
        self.store = operator.Store(self.config)
        self.accept("later", now=self.now + 2)
        page = self.store.receive({})
        self.assertEqual(len(page["messages"]), 2)
        self.assertEqual(base64.b64decode(page["messages"][0]["bodyBase64"]), body)
        first_ack = self.acknowledge(receipt, self.now + 2)
        self.store = operator.Store(self.config)
        repeated_ack = self.acknowledge(receipt, self.now + 3)
        self.assertTrue(repeated_ack["duplicate"])
        self.assertEqual(repeated_ack["acknowledgedAt"], first_ack["acknowledgedAt"])
        self.assertEqual(repeated_ack["retainUntil"], first_ack["retainUntil"])
        self.assertEqual([entry["receipt"]["id"] for entry in self.store.receive({})["messages"]], ["later"])

    def test_direct_retry_after_ack_recovers_receipt_without_new_handoff(self):
        _, receipt, _ = self.accept()
        self.acknowledge(receipt)
        self.store = operator.Store(self.config)
        status, repeated, _ = self.accept(now=self.now + 1, expires=self.now + 300)
        self.assertEqual(status, 200)
        self.assertTrue(repeated["duplicate"])
        self.assertEqual(repeated["acceptedAt"], receipt["acceptedAt"])
        self.assertEqual(self.store.receive({})["messages"], [])
        self.assertEqual(operator.inspect_store(self.config)["messages"], [])

    def test_local_ack_lost_output_recovers_through_a_new_public_process(self):
        _, receipt, _ = self.accept()
        request = {name: receipt[name] for name in ("source", "id", "bodySha256")}
        first = subprocess.run([sys.executable, str(OPERATOR_PATH), "ack", "--config", str(self.config_path)],
                               input=operator.json_bytes(request), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                               timeout=10, check=False)
        self.assertEqual(first.returncode, 0)
        code, repeated, diagnostic = self.command("ack", request)
        self.assertEqual((code, diagnostic), (0, b""))
        self.assertTrue(repeated["duplicate"])
        self.assertEqual(self.store.receive({})["messages"], [])

    def test_ack_digest_and_retained_pending_identity_prevent_stale_consumption(self):
        _, receipt, _ = self.accept(expires=self.now + 1)
        wrong = {name: receipt[name] for name in ("source", "id", "bodySha256")}
        wrong["bodySha256"] = "0" * 64
        self.assert_refusal("conflict", lambda: self.store.acknowledge(wrong))
        self.assert_refusal("conflict", lambda: self.accept(payload=b"replacement", now=self.now + 2))
        self.assertEqual(len(self.store.receive({})["messages"]), 1)
        self.acknowledge(receipt)
        self.accept(payload=b"replacement", now=self.now + 86401)
        with mock.patch.object(operator.time, "time", return_value=self.now + 86401):
            self.assert_refusal("conflict", lambda: self.acknowledge(receipt, self.now + 86401))
        self.assertEqual(len(self.store.receive({})["messages"]), 1)

    def test_receive_has_bounded_exact_output_and_stable_nonconsuming_continuation(self):
        _, first, _ = self.accept("one", payload=b"x" * 2048)
        self.accept("two", payload=b"y" * 2048)
        self.assert_refusal("too_large", lambda: self.store.receive({"maxBytes": 1024}))
        page = self.store.receive({"limit": 1, "maxBytes": 8192})
        self.assertLessEqual(len(operator.json_bytes(page)) + 1, 8192)
        self.assertTrue(page["hasMore"])
        self.assertEqual(self.store.receive({"limit": 1})["nextCursor"], page["nextCursor"])
        self.acknowledge(first)
        self.store = operator.Store(self.config)
        next_page = self.store.receive({"after": page["nextCursor"], "limit": 1})
        self.assertEqual(next_page["messages"][0]["receipt"]["id"], "two")
        self.assertGreater(next_page["nextCursor"], page["nextCursor"])
        self.assertFalse(next_page["hasMore"])
        code, observed, diagnostic = self.command("receive", {"limit": 1, "maxBytes": 8192})
        self.assertEqual((code, diagnostic), (0, b""))
        self.assertEqual(observed, self.store.receive({"limit": 1, "maxBytes": 8192}))

    def test_local_capacity_never_discards_pending_custody_or_live_ack_evidence(self):
        self.reconfigure(handoffs=1, acknowledgments=1)
        self.store = operator.Store(self.config)
        _, first, _ = self.accept("one", expires=self.now + 1)
        self.assert_refusal("capacity", lambda: self.accept("two", now=self.now + 2))
        self.acknowledge(first, self.now + 2)
        _, second, _ = self.accept("two", now=self.now + 2)
        self.assert_refusal("capacity", lambda: self.acknowledge(second, self.now + 2))
        self.assertEqual([entry["receipt"]["id"] for entry in self.store.receive({})["messages"]], ["two"])
        self.acknowledge(second, self.now + 86403)
        self.assertEqual(self.store.receive({})["messages"], [])
        self.assert_refusal("not_found", lambda: self.acknowledge(first, self.now + 86403))

    def test_migration_is_atomic_and_never_recreates_acknowledged_payload(self):
        _, receipt, body = self.accept()
        connection = sqlite3.connect(self.config["statePath"])
        connection.execute("DROP TABLE handoffs")
        connection.execute("DROP TABLE acknowledgments")
        connection.execute("DELETE FROM metadata WHERE name='local_custody_schema'")
        connection.execute("INSERT INTO revoked_admissions VALUES ('old-withdrawal')")
        connection.commit()
        connection.close()
        self.store = operator.Store(self.config)
        self.assertEqual(base64.b64decode(self.store.receive({})["messages"][0]["bodyBase64"]), body)
        self.acknowledge(receipt)
        self.store = operator.Store(self.config)
        observed = operator.inspect_store(self.config)
        self.assertEqual(observed["messages"], [])
        self.assertIn("old-withdrawal", observed["revokedAdmissions"])

    def test_custody_failure_rolls_back_wire_acceptance_and_nonce(self):
        connection = sqlite3.connect(self.config["statePath"])
        connection.execute("CREATE TRIGGER refuse_handoff BEFORE INSERT ON handoffs BEGIN SELECT RAISE(ABORT,'test'); END")
        connection.commit()
        connection.close()
        with self.assertRaises(sqlite3.IntegrityError):
            self.accept()
        connection = sqlite3.connect(self.config["statePath"])
        for table in ("messages", "handoffs", "nonces"):
            self.assertEqual(connection.execute("SELECT count(*) FROM " + table).fetchone()[0], 0)
        connection.execute("DROP TRIGGER refuse_handoff")
        connection.commit()
        connection.close()
        self.assertEqual(self.accept()[0], 201)

    def test_admission_install_is_explicit_idempotent_and_never_revives_withdrawal(self):
        grant = {**self.grant, "id": "next", "actor": "urn:test:another-actor"}
        code, added, diagnostic = self.command("admit", grant)
        self.assertEqual((code, diagnostic, added["duplicate"]), (0, b"", False))
        code, repeated, _ = self.command("admit", grant)
        self.assertEqual((code, repeated["duplicate"]), (0, True))
        code, conflict, _ = self.command("admit", {**grant, "expiresAt": grant["expiresAt"] + 1})
        self.assertEqual((code, conflict["code"]), (1, "conflict"))
        body = {"issuer": self.recipient_owner, "audience": self.recipient_actor,
                "admission_id": grant["id"], "request_id": "withdraw-next"}
        parameters = {"created": self.now, "expires": self.now + 60, "nonce": secrets.token_hex(16),
                      "keyId": self.recipient_key_id}
        with mock.patch.object(operator.time, "time", return_value=self.now):
            self.store.revoke(operator.json_bytes(body), body, "admission_id", operator.ADMISSION_PATH,
                              self.recipient_key.public_key(), parameters, self.pins)
        self.store = operator.Store(self.config)
        code, refused, _ = self.command("admit", grant)
        self.assertEqual((code, refused["code"]), (1, "not_admitted"))
        self.assertIn(grant["id"], operator.inspect_store(self.config)["revokedAdmissions"])

    def test_admission_requires_current_pins_valid_scope_and_finite_capacity(self):
        self.reconfigure(admissions=1)
        self.store = operator.Store(self.config)
        grant = {**self.grant, "id": "new"}
        self.assert_refusal("capacity", lambda: self.store.admit(grant))
        self.assert_refusal("unauthorized", lambda: self.store.admit({**grant, "owner": "urn:test:untrusted"}))
        self.assert_refusal("invalid", lambda: self.store.admit({**grant, "recipient": "urn:test:other-recipient"}))
        self.assert_refusal("invalid", lambda: self.store.admit({**grant, "active": False}))
        code, result, diagnostic = self.command("admit", {**grant, "receivedPayload": "private-test-marker"})
        self.assertEqual((code, result), (1, {"outcome": "rejected", "code": "invalid"}))
        self.assertNotIn(b"private-test-marker", diagnostic)

    def test_local_admission_default_preserves_legacy_initial_grants_above_control_limit(self):
        self.config_data["statePath"] = str(self.root / "legacy-limits.sqlite")
        self.config_data["admissions"].append({**self.grant, "id": "second-initial"})
        self.reconfigure(controls=1)
        self.assertEqual(self.config["limits"]["controls"], 1)
        self.assertEqual(self.config["limits"]["admissions"], 2)
        store = operator.Store(self.config)
        self.assertTrue(store.admit(self.config_data["admissions"][1])["duplicate"])
        self.assert_refusal("capacity", lambda: store.admit({**self.grant, "id": "third"}))
        self.reconfigure(admissions=1)
        self.assert_refusal("invalid", lambda: operator.Store(self.config))


if __name__ == "__main__":
    unittest.main()
