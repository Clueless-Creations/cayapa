import sys

if __name__ == "__main__" and sys.path and sys.path[0] == __file__.rsplit("/", 1)[0]:
    sys.path.pop(0)

import argparse
import contextlib
import datetime
import importlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest import mock

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID


PACKAGE_PATH = Path(__file__).resolve().parent
PACKAGE_SPEC = importlib.util.spec_from_file_location("cayapa_direct", PACKAGE_PATH / "__init__.py",
                                                     submodule_search_locations=[str(PACKAGE_PATH)])
PACKAGE = importlib.util.module_from_spec(PACKAGE_SPEC)
sys.modules["cayapa_direct"] = PACKAGE
PACKAGE_SPEC.loader.exec_module(PACKAGE)
host = importlib.import_module("cayapa_direct.host")


class NativeHostContractTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="cayapa-host-contract-")
        self.root = Path(self.directory.name)
        key = ec.generate_private_key(ec.SECP256R1())
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
        now = datetime.datetime.now(datetime.timezone.utc)
        certificate = x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key()).serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=1)).not_valid_after(now + datetime.timedelta(days=1)).add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False).add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True).sign(key, hashes.SHA256())
        self.certificate = self.root / "tls.pem"
        self.private_tls = self.root / "tls-private.pem"
        self.certificate.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
        self.private_tls.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                       serialization.NoEncryption()))
        self.private_tls.chmod(0o600)
        self.home = self.root / "first-host"
        self.owner_directory = self.root / "first-owner"
        host.initialize(self.home, self.initialization("first", self.owner_directory))
        self.first = host.load_host(self.home)
        self.remote_home = self.root / "second-host"
        self.remote_owner = self.root / "second-owner"
        host.initialize(self.remote_home, self.initialization("second", self.remote_owner, 19443))
        self.second = host.load_host(self.remote_home)
        self.contact = host.introduction(self.second)
        self.contact_path = self.root / "second-contact.json"
        host.save(self.contact_path, self.contact)
        self.trust_input = self.trust_request(self.contact, self.contact_path)
        self.payload = self.root / "payload.bin"
        self.payload.write_bytes(b"opaque input that is never executed")
        self.expiry = datetime.datetime.fromtimestamp(int(time.time()) + 300, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def tearDown(self):
        self.directory.cleanup()

    def initialization(self, identity, owner_directory, port=18443):
        return {"owner": "urn:test:" + identity + "-owner", "actor": "urn:test:" + identity + "-actor",
                "ownerKeyId": "urn:test:" + identity + "-owner-key", "actorKeyId": "urn:test:" + identity + "-actor-key",
                "origin": "https://localhost:" + str(port), "ownerDirectory": str(owner_directory),
                "tlsCertificateFile": str(self.certificate), "tlsPrivateKeyFile": str(self.private_tls),
                "clientCaFile": str(self.certificate)}

    def trust_request(self, contact, filename):
        return {"contactFile": str(filename), "expectedOwner": contact["owner"], "expectedActor": contact["actor"],
                "expectedOrigin": contact["origin"], "ownerThumbprint": contact["ownerThumbprint"]}

    def execute(self, command, value, owner=False):
        arguments = argparse.Namespace(command=command, home=str(self.home),
                                       owner_config=str(self.owner_directory / "owner.json") if owner else None)
        return host.execute(arguments, value)

    def trust_peer(self):
        self.execute("trust", self.trust_input, owner=True)
        self.first = host.load_host(self.home)

    def prepare(self, identifier="intent-1"):
        return self.execute("prepare", {"peer": self.second["actor"], "id": identifier,
                                        "mediaType": "application/octet-stream", "payloadFile": str(self.payload),
                                        "expiresAt": self.expiry})

    def prepare_send(self):
        self.trust_peer()
        self.execute("delegate", {"peer": self.second["actor"], "id": "authority-1"}, owner=True)
        return self.prepare()

    def shared_owner_host(self):
        home = self.root / "same-owner-host"
        value = self.initialization("same-owner", self.owner_directory, 20443)
        value.pop("ownerDirectory")
        value.update({"owner": self.first["owner"], "ownerKeyId": self.first["ownerKeyId"]})
        arguments = argparse.Namespace(command="init", home=str(home), owner_config=str(self.owner_directory / "owner.json"))
        host.execute(arguments, value)
        return home, host.load_host(home)

    def assert_local_error(self, code, action):
        with self.assertRaises(host.LocalError) as caught:
            action()
        self.assertEqual(str(caught.exception), code)

    def main(self, command, value, raw=None):
        output = io.StringIO()
        stream = io.TextIOWrapper(io.BytesIO(host.encode(value) if raw is None else raw), encoding="utf-8")
        with mock.patch.object(sys, "argv", ["cayapa-direct", command, "--home", str(self.home)]), mock.patch.object(sys, "stdin", stream), contextlib.redirect_stdout(output):
            code = host.main()
        return code, json.loads(output.getvalue()), output.getvalue()

    def test_owner_keys_remain_outside_host_and_public_introduction_is_inert(self):
        self.assertFalse(Path(self.first["ownerPublicKeyFile"]).is_relative_to(self.owner_directory))
        self.assertTrue((self.owner_directory / "private.pem").exists())
        exported = self.execute("export", {})
        self.assertNotIn("private", json.dumps(exported))
        self.assertNotIn("delegation", exported)
        self.assert_local_error("owner_required", lambda: self.execute("trust", self.trust_input))
        self.assertEqual(host.load_host(self.home)["peers"], {})
        result = self.execute("trust", self.trust_input, owner=True)
        self.assertFalse(result["admissionGranted"])
        self.assertEqual(host.document(self.home / "receiver.json")["admissions"], [])

    def test_owner_directory_aliases_cannot_place_owner_keys_inside_agent_home(self):
        alias_home = self.root / "intermediate" / ".." / "nested-host"
        inside_owner = self.root / "nested-host" / "owner"
        self.assert_local_error("owner_separation", lambda: host.initialize(alias_home, self.initialization("alias", inside_owner)))
        self.assertFalse(inside_owner.exists())
        linked_home = self.root / "linked-host"
        link = self.root / "owner-alias"
        link.symlink_to(linked_home, target_is_directory=True)
        self.assert_local_error("owner_separation", lambda: host.initialize(linked_home, self.initialization("linked", link / "owner")))
        self.assertFalse((linked_home / "owner").exists())

    def test_same_owner_initialization_reuses_only_the_public_root_and_supports_mutual_trust(self):
        private_before = (self.owner_directory / "private.pem").read_bytes()
        same_home, same = self.shared_owner_host()
        self.assertEqual(host.public_key(same["ownerPublicKeyFile"]).public_bytes_raw(),
                         host.public_key(self.first["ownerPublicKeyFile"]).public_bytes_raw())
        self.assertNotEqual(host.public_key(same["actorPublicKeyFile"]).public_bytes_raw(),
                            host.public_key(self.first["actorPublicKeyFile"]).public_bytes_raw())
        self.assertEqual((self.owner_directory / "private.pem").read_bytes(), private_before)
        self.assertFalse(any(path.read_bytes() == private_before for path in same_home.glob("*.pem")))
        contact = host.introduction(same)
        contact_path = self.root / "same-owner-contact.json"
        host.save(contact_path, contact)
        self.execute("trust", self.trust_request(contact, contact_path), owner=True)
        original_contact = host.introduction(self.first)
        original_path = self.root / "first-contact.json"
        host.save(original_path, original_contact)
        arguments = argparse.Namespace(command="trust", home=str(same_home), owner_config=str(self.owner_directory / "owner.json"))
        host.execute(arguments, self.trust_request(original_contact, original_path))
        self.assertEqual(set(host.load_host(self.home)["peers"]), {same["actor"]})
        self.assertEqual(set(host.load_host(same_home)["peers"]), {self.first["actor"]})
        self.assertEqual(len(host.document(same_home / "receiver.json")["trustedOwners"]), 1)
        self.assertEqual(host.document(same_home / "receiver.json")["admissions"], [])

    def test_existing_owner_requires_exact_identity_key_pair_and_separate_home(self):
        destination = self.root / "refused-home"
        value = self.initialization("reuse", self.owner_directory)
        value.pop("ownerDirectory")
        value.update({"owner": self.first["owner"], "ownerKeyId": self.first["ownerKeyId"]})
        owner_path = str(self.owner_directory / "owner.json")
        self.assert_local_error("owner_required", lambda: host.initialize(destination, {**value, "owner": "urn:test:wrong-owner"}, owner_path))
        self.assert_local_error("owner_required", lambda: host.initialize(destination, {**value, "ownerKeyId": "urn:test:wrong-owner-key"}, owner_path))
        owner = host.document(self.owner_directory / "owner.json")
        bad_path = self.owner_directory / "mismatched-public.json"
        host.save(bad_path, {**owner, "publicKeyFile": str(self.remote_owner / "public.pem")})
        self.assert_local_error("owner_required", lambda: host.initialize(destination, value, str(bad_path)))
        self.assert_local_error("owner_separation", lambda: host.initialize(self.owner_directory / "nested-agent", value, owner_path))
        self.assert_local_error("invalid", lambda: host.initialize(destination, {**value, "ownerDirectory": str(self.root / "another-owner")}, owner_path))
        self.assertFalse(destination.exists())

    def test_shared_owner_issuance_journal_prevents_cross_actor_delegation_id_collision(self):
        self.trust_peer()
        same_home, same = self.shared_owner_host()
        arguments = argparse.Namespace(command="trust", home=str(same_home), owner_config=str(self.owner_directory / "owner.json"))
        host.execute(arguments, self.trust_input)
        request = {"peer": self.second["actor"], "id": "owner-wide-intent", "lifetimeSeconds": 300}
        first = self.execute("delegate", request, owner=True)
        first_token = host.read(host.delegation_path(self.home, self.second["actor"]), private=True)
        arguments.command = "delegate"
        self.assert_local_error("conflict", lambda: host.execute(arguments, request))
        self.assertFalse(host.delegation_path(same_home, self.second["actor"]).exists())
        second = host.execute(arguments, {**request, "id": "other-actor-intent"})
        self.assertEqual((first["duplicate"], second["duplicate"]), (False, False))
        repeated = self.execute("delegate", request, owner=True)
        self.assertTrue(repeated["duplicate"])
        self.assertEqual(host.read(host.delegation_path(self.home, self.second["actor"]), private=True), first_token)
        journal = self.owner_directory / "delegations.sqlite"
        self.assertTrue(journal.exists())
        self.assertFalse((self.home / "delegations" / "issued.sqlite").exists())
        self.assertFalse((same_home / "delegations" / "issued.sqlite").exists())
        connection = sqlite3.connect(journal)
        try:
            rows = connection.execute("SELECT issuer,id,intent FROM issued ORDER BY id").fetchall()
        finally:
            connection.close()
        self.assertEqual(len(rows), 2)
        self.assertEqual({row[0] for row in rows}, {self.first["owner"]})
        self.assertEqual({json.loads(row[2])["source"] for row in rows}, {self.first["actor"], same["actor"]})

    def test_unverified_contact_cannot_change_pins_or_existing_association(self):
        wrong = {**self.trust_input, "ownerThumbprint": "unverified"}
        self.assert_local_error("introduction_mismatch", lambda: self.execute("trust", wrong, owner=True))
        self.assertEqual(host.load_host(self.home)["peers"], {})
        self.trust_peer()
        changed = {**self.contact, "origin": "https://localhost:20443"}
        host.save(self.contact_path, changed, replace=True)
        self.assert_local_error("conflict", lambda: self.execute("trust", self.trust_request(changed, self.contact_path), owner=True))
        self.assertEqual(host.load_host(self.home)["peers"][self.second["actor"]]["origin"], self.second["origin"])

    def test_serialized_trust_reloads_state_and_preserves_another_completed_peer(self):
        stale = host.load_host(self.home)
        self.trust_peer()
        third_home = self.root / "third-host"
        host.initialize(third_home, self.initialization("third", self.root / "third-owner", 20443))
        third_contact = host.introduction(host.load_host(third_home))
        third_path = self.root / "third-contact.json"
        host.save(third_path, third_contact)
        original_load = host.load_host
        reads = 0

        def stale_first_read(home):
            nonlocal reads
            reads += 1
            return stale if reads == 1 else original_load(home)

        with mock.patch.object(host, "load_host", side_effect=stale_first_read):
            self.execute("trust", self.trust_request(third_contact, third_path), owner=True)
        self.assertEqual(set(host.load_host(self.home)["peers"]), {self.second["actor"], third_contact["actor"]})

    def test_named_delegation_is_idempotent_and_never_changes_its_approved_scope(self):
        self.trust_peer()
        request = {"peer": self.second["actor"], "id": "authority-1", "lifetimeSeconds": 300}
        first = self.execute("delegate", request, owner=True)
        token = host.read(host.delegation_path(self.home, self.second["actor"]), private=True)
        repeated = self.execute("delegate", request, owner=True)
        self.assertTrue(repeated["duplicate"])
        self.assertEqual(first["expiresAt"], repeated["expiresAt"])
        self.assertEqual(token, host.read(host.delegation_path(self.home, self.second["actor"]), private=True))
        claims = host.wire.strict_json(host.wire.url64decode(token.decode("ascii").split(".")[1]))
        self.assertEqual((claims["iss"], claims["sub"], claims["aud"], claims["scope"]),
                         (self.first["owner"], self.first["actor"], self.second["actor"], "cayapa:deliver"))
        self.assertEqual(claims["exp"] - claims["iat"], 300)
        self.assert_local_error("conflict", lambda: self.execute("delegate", {**request, "lifetimeSeconds": 301}, owner=True))

    def test_prepared_intent_is_exact_and_does_not_require_the_owner_private_key(self):
        self.prepare_send()
        (self.owner_directory / "private.pem").unlink()
        (self.owner_directory / "delegations.sqlite").unlink()
        repeated = self.prepare()
        self.assertEqual(repeated["outcome"], "prepared")
        self.payload.write_bytes(b"changed bytes")
        self.assert_local_error("conflict", self.prepare)
        with mock.patch.object(host, "local_operator", return_value={"outcome": "unknown", "httpStatus": 0, "code": "transport"}):
            result = self.execute("send", {"id": "intent-1"})
        self.assertEqual(result["outcome"], "unknown")
        self.assertEqual(result["attempts"], 1)

    def test_local_admission_review_binds_peer_grant_owner_and_retries(self):
        grant = {"id": "grant-review", "peer": self.second["actor"], "notBefore": int(time.time()), "expiresAt": int(time.time()) + 300}
        self.assert_local_error("unknown_peer", lambda: self.execute("stage-admission", grant))
        self.trust_peer()
        request = self.execute("stage-admission", grant)
        self.assertEqual(self.execute("pending-admissions", {})["items"], [request])
        self.assert_local_error("conflict", lambda: self.execute("stage-admission", dict(grant, expiresAt=grant["expiresAt"] + 1)))
        approve = {"id": grant["id"], "actor": self.first["actor"], "digest": request["digest"], "decision": "approve"}
        self.assert_local_error("owner_required", lambda: self.execute("decide-admission", approve))
        self.assert_local_error("conflict", lambda: self.execute("decide-admission", dict(approve, digest="changed"), owner=True))
        with mock.patch.object(host, "admit", side_effect=[{"outcome": "unknown"}, {"outcome": "admitted"}]) as admit:
            self.assertEqual(self.execute("decide-admission", approve, owner=True)["review"], "approving")
            self.assert_local_error("conflict", lambda: self.execute("decide-admission", dict(approve, decision="reject"), owner=True))
            self.assertEqual(self.execute("decide-admission", approve, owner=True)["review"], "approved")
            self.assertEqual(self.execute("decide-admission", approve, owner=True)["review"], "approved")
            self.assertEqual(admit.call_count, 2)
        self.assertEqual(self.execute("pending-admissions", {})["items"], [])
        request = self.execute("stage-admission", dict(grant, id="another-grant"))
        reject = {"id": request["id"], "digest": request["digest"], "actor": request["actor"], "decision": "reject"}
        self.assertEqual(self.execute("decide-admission", reject, owner=True)["review"], "rejected")
        self.assert_local_error("conflict", lambda: self.execute("decide-admission", dict(reject, decision="approve"), owner=True))

    def test_review_uses_content_free_metadata_and_never_redispatches_an_uncertain_approval(self):
        self.prepare_send()
        listed = self.execute("exchanges", {"pending": True})["items"][0]
        self.assertEqual(
            set(listed),
            {
                "id",
                "profile",
                "actor",
                "owner",
                "audience",
                "peerAddress",
                "bodySha256",
                "review",
                "attempts",
                "expiresAt",
                "outcome",
            },
        )
        review = {key: listed[key] for key in ("id", "actor", "audience", "bodySha256")}
        self.assert_local_error(
            "conflict", lambda: self.execute("decide", dict(review, decision="approve", audience=[]))
        )
        with mock.patch.object(
            host, "local_operator", return_value={"outcome": "unknown", "code": "transport"}
        ) as send:
            for _ in range(2):
                value = self.execute("decide", dict(review, decision="approve"))
                self.assertEqual((value["outcome"], value["attempts"]), ("unknown", 1))
            send.assert_called_once()
        self.assertEqual(self.execute("exchanges", {"pending": True})["items"], [])
        self.prepare("new-intent")
        listed = self.execute("exchanges", {"pending": True})["items"][0]
        self.execute("decide", {key: listed[key] for key in review} | {"decision": "reject"})
        self.assert_local_error("draft_rejected", lambda: self.execute("send", {"id": "new-intent"}))

    def test_direct_text_staging_preserves_the_pinned_peer_and_never_dispatches(self):
        self.trust_peer()
        args = {"id":"text-intent","actor":self.first["actor"],"peer":self.second["actor"],
                "expiresAt":self.expiry,"text":"private example"}
        staged = self.execute("stage",args)
        self.assertEqual((staged["attempts"],staged["review"],staged["audience"]),(0,"pending",[self.second["actor"]]))
        self.assertNotIn("private example",json.dumps(staged))
        self.assertNotIn("private example", json.dumps(self.execute("exchanges", {"pending": True})))
        self.assertEqual(self.execute("review-intent", {"id": args["id"]})["text"], args["text"])
        self.prepare("opaque-only")
        self.assert_local_error("not_found", lambda: self.execute("review-intent", {"id": "opaque-only"}))
        self.assertEqual(self.execute("stage",args),staged)
        self.assert_local_error("conflict",lambda:self.execute("stage",{**args,"text":"changed"}))

    def test_refusal_after_unknown_never_erases_earlier_uncertainty(self):
        self.prepare_send()
        outcomes = [{"outcome": "unknown", "httpStatus": 0, "code": "transport"},
                    {"outcome": "rejected", "httpStatus": 403, "code": "not_admitted"}]
        with mock.patch.object(host, "local_operator", side_effect=outcomes):
            first = self.execute("send", {"id": "intent-1"})
            second = self.execute("send", {"id": "intent-1"})
        self.assertEqual((first["outcome"], second["outcome"]), ("unknown", "unknown"))
        self.assertTrue(second["uncertain"])
        self.assertEqual(second["lastAttempt"]["outcome"], "rejected")
        self.assertEqual(second["attempts"], 2)
        with mock.patch.object(host.time, "time", return_value=int(time.time()) + 86401):
            expired = self.execute("send", {"id": "intent-1"})
        self.assertEqual((expired["outcome"], expired["retryStopped"]), ("unknown", "expired"))
        self.assertEqual(expired["attempts"], 2)

    def test_transport_or_persistence_failure_keeps_uncertainty_in_public_output(self):
        self.prepare_send()
        with mock.patch.object(host, "local_operator", side_effect=OSError("private-credential-path")):
            code, result, printed = self.main("send", {"id": "intent-1"})
        self.assertEqual(code, 2)
        self.assertEqual(result["outcome"], "unknown")
        self.assertNotIn("private-credential-path", printed)
        retained = self.execute("status", {"id": "intent-1"})
        self.assertEqual((retained["outcome"], retained["attempts"]), ("unknown", 1))

    def test_native_adapter_unusable_output_is_unknown_after_dispatch(self):
        self.prepare_send()
        result = argparse.Namespace(stdout=b"[]", returncode=0)
        with mock.patch.object(host, "bounded_run", return_value=result):
            observed = self.execute("send", {"id": "intent-1"})
        self.assertEqual(observed["outcome"], "unknown")
        self.assertEqual(observed["attempts"], 1)

    def test_probe_requires_typed_capability_arrays_and_one_content_type(self):
        self.trust_peer()
        valid = dict(host.wire.CAPABILITIES)

        class Response:
            status = 200

            def __init__(self, body, headers):
                self.body = body
                self.headers = headers

            def read(self, bound):
                return host.encode(self.body)[:bound]

            def getheader(self, name, default=None):
                return next((value for key, value in self.headers if key.lower() == name.lower()), default)

            def getheaders(self):
                return self.headers

        for body, headers in (
            ({**valid, "profiles": "direct/0.3", "bindings": "http-message/0.3", "security": "http-signatures/0.3"}, [("Content-Type", "application/json")]),
            (valid, [("Content-Type", "application/json"), ("Content-Type", "application/json")]),
        ):
            with self.subTest(headers=len(headers)):
                connection = mock.Mock()
                connection.getresponse.return_value = Response(body, headers)
                with mock.patch.object(host.http.client, "HTTPSConnection", return_value=connection):
                    result = self.execute("probe", {"peer": self.second["actor"]})
                self.assertEqual(result["outcome"], "unknown")

    def test_raw_input_bound_rejects_whitespace_amplification_before_execution(self):
        code, result, printed = self.main("prepare", {}, b"{}" + b" " * host.MAX_INPUT)
        self.assertEqual(code, 2)
        self.assertEqual(result["code"], "too_large")
        self.assertNotIn("payload", printed)


if __name__ == "__main__":
    unittest.main()
