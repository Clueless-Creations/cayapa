import argparse
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "protocol/conformance"))
SPEC = importlib.util.spec_from_file_location("direct_fixture_setup", ROOT / "protocol/conformance/run_direct.py")
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)


def require(value, message):
    if not value:
        raise RuntimeError(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class CaptureFailure(RuntimeError):
    def __init__(self, reason, output_bytes=0):
        self.output_bytes = output_bytes
        super().__init__(reason)


def capture(command, directory, environment, *, value=b"", timeout=18, max_output=1048577, build=False):
    deadline = time.monotonic() + timeout
    with tempfile.TemporaryFile() as incoming:
        incoming.write(value)
        incoming.seek(0)
        process = subprocess.Popen(command, cwd=directory, env=environment, stdin=incoming,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT if build else subprocess.DEVNULL,
                                   bufsize=0, start_new_session=True)
        raw = bytearray()
        finished = threading.Event()
        failed = threading.Event()

        def consume():
            try:
                while len(raw) <= max_output:
                    block = process.stdout.read(min(65536, max_output + 1 - len(raw)))
                    if not block:
                        break
                    raw.extend(block)
            except (OSError, ValueError):
                failed.set()
            finally:
                finished.set()

        reader = threading.Thread(target=consume, daemon=True)
        reader.start()
        try:
            if not finished.wait(max(0, deadline - time.monotonic())):
                raise CaptureFailure("Installed host process exceeded its deadline; private output withheld", len(raw))
            if failed.is_set() or len(raw) > max_output:
                raise CaptureFailure("Installed host process exceeded its output bound; private output withheld", len(raw))
            try:
                code = process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise CaptureFailure("Installed host process exceeded its deadline; private output withheld", len(raw)) from None
            return subprocess.CompletedProcess(command, code, bytes(raw))
        finally:
            fixture.stop_process(process)
            process.stdout.close()
            reader.join(timeout=1)


def run_build(command, directory, environment):
    result = capture(command, directory, environment, timeout=120, max_output=2097152, build=True)
    require(result.returncode == 0, "Installed host package build failed; private output withheld")


def verify(destination):
    cases = []

    def check(name, condition):
        cases.append({"id": name, "status": "passed" if condition else "failed"})
        require(condition, "Direct host contract failed: " + name)

    source_paths = [ROOT / "operators/python" / name for name in ("operator.py", "host.py", "_process.py", "__init__.py", "pyproject.toml")]
    source_paths.append(ROOT / "operators/node/operator.mjs")
    source_hashes = {str(path.relative_to(ROOT)): sha(path) for path in source_paths}
    report = {"status": "running", "profile": "direct/0.3", "cases": cases, "sourceHashes": source_hashes,
              "actualModelHostObserved": False, "publicInternetDeployment": False,
              "setup": "Installed wheel in a separate virtual environment with the declared cryptography dependency inherited from the runner; independent Node peer copied outside checkout; disposable localhost TLS CA; distinct owner and actor keys and stores"}
    started = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix="cayapa-installed-direct-") as temporary:
            root = Path(temporary)
            os.chmod(root, 0o700)
            source = root / "package"
            shutil.copytree(ROOT / "operators/python", source, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "build", "*.egg-info"))
            peer_source = root / "node-operator.mjs"
            shutil.copyfile(ROOT / "operators/node/operator.mjs", peer_source)
            environment = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR") if key in os.environ}
            environment["PYTHONNOUSERSITE"] = "1"
            wheels = root / "wheels"
            wheels.mkdir()
            run_build([sys.executable, "-m", "pip", "wheel", "--no-deps", "--no-build-isolation", "--wheel-dir", str(wheels), str(source)], root, environment)
            wheel = next(wheels.glob("*.whl"))
            report["wheelSha256"] = sha(wheel)
            virtual = root / "venv"
            run_build([sys.executable, "-m", "venv", "--system-site-packages", str(virtual)], root, environment)
            run_build([str(virtual / "bin/python"), "-m", "pip", "install", "--no-deps", str(wheel)], root, environment)
            cli = virtual / "bin/cayapa-direct"
            shutil.rmtree(source)
            check("installed-command-outside-source", cli.is_file() and not source.exists())
            certificates = fixture.Certificates(root)
            cert_file, tls_key = certificates.server("host")
            own = root / "host"
            owner_dir = root / "owner"
            owner_config = owner_dir / "owner.json"
            origin = "https://localhost:" + str(fixture.free_port())
            host_actor = "urn:host:installed-actor"
            host_owner = "urn:host:installed-owner"

            def command(name, value=None, admin=False, home=None):
                argv = [str(cli), name, "--home", str(own if home is None else home)]
                if admin:
                    argv.extend(["--owner-config", str(owner_config)])
                result = capture(argv, root, environment, value=fixture.packed(value or {}))
                require(len(result.stdout) <= 1048577, "Installed command output exceeded its declared bound")
                return json.loads(result.stdout), result.returncode

            value, code = command("init", {"owner": host_owner, "actor": host_actor, "ownerKeyId": "urn:host:owner-key",
                                          "actorKeyId": "urn:host:actor-key", "origin": origin, "ownerDirectory": str(owner_dir),
                                          "tlsCertificateFile": str(cert_file), "tlsPrivateKeyFile": str(tls_key), "clientCaFile": str(certificates.ca_file)})
            check("separate-owner-and-actor-initialization", code == 0 and value["outcome"] == "initialized" and not (own / "owner-private.pem").exists())
            own_contact, code = command("export")
            check("public-introduction-has-no-private-key-or-token", code == 0 and set(own_contact["ownerJwk"]) == {"crv", "kty", "x"} and "private" not in json.dumps(own_contact) and "delegation" not in own_contact)
            same = root / "same-owner-host"
            same_actor = "urn:host:same-owner-actor"
            same_origin = "https://localhost:" + str(fixture.free_port())
            original_owner_key = sha(owner_dir / "private.pem")
            value, code = command("init", {"owner": host_owner, "actor": same_actor, "ownerKeyId": "urn:host:owner-key",
                                          "actorKeyId": "urn:host:same-owner-actor-key", "origin": same_origin,
                                          "tlsCertificateFile": str(cert_file), "tlsPrivateKeyFile": str(tls_key),
                                          "clientCaFile": str(certificates.ca_file)}, admin=True, home=same)
            check("same-owner-second-host-retains-root-and-separates-actor-keys", code == 0 and value["outcome"] == "initialized"
                  and sha(owner_dir / "private.pem") == original_owner_key and (same / "owner-public.pem").read_bytes() == (own / "owner-public.pem").read_bytes()
                  and (same / "actor-public.pem").read_bytes() != (own / "actor-public.pem").read_bytes()
                  and all(sha(path) != original_owner_key for path in same.glob("*.pem")))
            same_contact, code = command("export", home=same)
            require(code == 0 and same_contact["ownerJwk"] == own_contact["ownerJwk"], "Same-owner installed host exported a different owner root")
            mutual = []
            for label, directory, introduction in (("same", own, same_contact), ("original", same, own_contact)):
                introduction_file = root / (label + "-contact.json")
                fixture.private_file(introduction_file, fixture.packed(introduction))
                value, code = command("trust", {"contactFile": str(introduction_file), "expectedOwner": introduction["owner"],
                                                "expectedActor": introduction["actor"], "expectedOrigin": introduction["origin"],
                                                "ownerThumbprint": introduction["ownerThumbprint"]}, admin=True, home=directory)
                config = json.loads((directory / "receiver.json").read_text())
                mutual.append(code == 0 and value["outcome"] == "trusted" and value["admissionGranted"] is False
                              and len(config["trustedOwners"]) == 1 and config["admissions"] == [])
            check("same-owner-hosts-approve-mutual-contact-without-implicit-admission", all(mutual))
            identity = SimpleNamespace(owner=host_owner, actor=host_actor, owner_id="urn:host:owner-key", public_file=own / "owner-public.pem")
            peer_identity = fixture.Identity(root, "node")
            node = fixture.Operator(["node", str(peer_source)], root, "node", peer_identity, identity, certificates)
            peer_jwk = {"crv": "Ed25519", "kty": "OKP", "x": fixture.url64(fixture.public_bytes(peer_identity.owner_key))}
            fingerprint = fixture.url64(hashlib.sha256(fixture.packed(peer_jwk)).digest())
            contact = {"format": "cayapa-local-contact/1", "owner": peer_identity.owner, "actor": peer_identity.actor,
                       "ownerKeyId": peer_identity.owner_id, "origin": node.origin, "ownerJwk": peer_jwk, "ownerThumbprint": fingerprint}
            contact_file = root / "peer-contact.json"
            fixture.private_file(contact_file, fixture.packed(contact))
            trust = {"contactFile": str(contact_file), "expectedOwner": peer_identity.owner, "expectedActor": peer_identity.actor,
                     "expectedOrigin": node.origin, "ownerThumbprint": fingerprint}
            value, code = command("trust", trust)
            check("owner-required-for-peer-administration", code != 0 and value["code"] == "owner_required")
            value, code = command("trust", {**trust, "ownerThumbprint": "unverified"}, admin=True)
            check("independently-verified-key-introduction-required", code != 0 and value["code"] == "introduction_mismatch")
            value, code = command("trust", trust, admin=True)
            check("approved-introduction-does-not-grant-admission", code == 0 and value["admissionGranted"] is False and json.loads((own / "receiver.json").read_text())["admissions"] == [])
            token_request = {"peer": peer_identity.actor, "id": "host-delegation", "lifetimeSeconds": 900}
            value, code = command("delegate", token_request, admin=True)
            check("owner-issued-bounded-delegation", code == 0 and value["outcome"] == "delegated")
            token_file = own / "delegations" / (hashlib.sha256(peer_identity.actor.encode()).hexdigest() + ".jwt")
            token_bytes = token_file.read_bytes()
            value, code = command("delegate", token_request, admin=True)
            check("delegation-issuance-retry-preserves-exact-token", code == 0 and value["duplicate"] is True and token_file.read_bytes() == token_bytes)
            value, code = command("delegate", {**token_request, "lifetimeSeconds": 800}, admin=True)
            check("changed-delegation-intent-conflicts", code != 0 and value["code"] == "conflict")
            value, code = command("trust", trust, admin=True, home=same)
            require(code == 0 and value["outcome"] == "trusted", "Same-owner host could not approve the independent peer")
            value, code = command("delegate", token_request, admin=True, home=same)
            same_token_file = same / "delegations" / token_file.name
            check("shared-owner-delegation-id-reuse-by-another-actor-refused", code != 0 and value["code"] == "conflict" and not same_token_file.exists())
            value, code = command("delegate", {**token_request, "id": "same-owner-separate-intent"}, admin=True, home=same)
            check("shared-owner-distinct-actor-delegation-keeps-original-token", code == 0 and value["outcome"] == "delegated"
                  and same_token_file.is_file() and same_token_file.read_bytes() != token_bytes and token_file.read_bytes() == token_bytes)
            payload = bytes(range(256)) * 16
            payload_file = root / "payload.bin"
            fixture.private_file(payload_file, payload)

            def prepare(identifier, expiry=None):
                return command("prepare", {"peer": peer_identity.actor, "id": identifier, "mediaType": "application/octet-stream",
                                           "payloadFile": str(payload_file), "expiresAt": expiry or fixture.utc(int(time.time()) + 600)})

            def node_send(identifier, raw=None):
                body = raw or fixture.packed({"specversion": "1.0", "type": "dev.cayapa.message", "source": peer_identity.actor,
                                              "id": identifier, "datacontenttype": "application/octet-stream", "data_base64": fixture.b64(payload),
                                              "cayapaowner": peer_identity.owner, "cayapato": host_actor, "cayapaprofile": "direct/0.3",
                                              "cayapaexpires": fixture.utc(int(time.time()) + 600)})
                request = {"endpoint": origin + "/cayapa/v0.3/messages", "bodyBase64": fixture.b64(body),
                           "delegation": peer_identity.token(host_actor), "keyId": peer_identity.actor_id, "privateKeyFile": str(peer_identity.actor_file)}
                response, exit_code = node.invoke("request", request)
                return response, exit_code, body

            receiver = None
            try:
                node.start()
                receiver = subprocess.Popen([str(cli), "serve", "--home", str(own)], cwd=root, env=environment,
                                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
                ready = threading.Event()
                ready_value = []

                def await_ready():
                    try:
                        ready_value.append(json.loads(receiver.stdout.readline(1025)))
                    except (OSError, ValueError):
                        pass
                    finally:
                        ready.set()

                threading.Thread(target=await_ready, daemon=True).start()
                check("installed-receiver-starts-with-verified-tls", ready.wait(10) and ready_value == [{"ready": True}])
                value, code = command("probe", {"peer": peer_identity.actor})
                check("approved-peer-capability-preflight", code == 0 and value["outcome"] == "compatible" and value["verifiedTls"] is True)
                value, code = command("trust", trust, admin=True)
                check("live-receiver-pin-edit-refused", code != 0 and value["code"] == "busy")
                value, code, rejected_body = node_send("unadmitted")
                check("trusted-but-unadmitted-peer-refused", code == 1 and value.get("code") == "not_admitted")
                now = int(time.time())
                admission = {"peer": peer_identity.actor, "id": "host-admission", "notBefore": now - 1, "expiresAt": now + 3600}
                review, code = command("stage-admission", admission)
                check("local-admission-proposal-remains-pending", code == 0 and review["review"] == "pending")
                proposals, code = command("pending-admissions", {})
                check("local-admission-review-identifies-peer-and-receiver", code == 0 and proposals["items"] == [review])
                decision = {"id": review["id"], "actor": review["actor"], "digest": review["digest"], "decision": "approve"}
                value, code = command("decide-admission", decision, admin=True)
                check("live-local-admission-added-without-reset", code == 0 and value["outcome"] == "admitted")
                value, code = command("admit", admission, admin=True)
                check("local-admission-intent-idempotent", code == 0 and value["duplicate"] is True)
                owner_private = owner_dir / "private.pem"
                hidden_owner = owner_dir / "offline-owner.pem"
                owner_private.rename(hidden_owner)
                value, code = prepare("outgoing-one")
                check("prepare-with-owner-private-key-unavailable", code == 0 and value["outcome"] == "prepared")
                value, code = command("status", {"id": "outgoing-one"})
                check("prepared-intent-survives-new-host-process", code == 0 and value["attempts"] == 0 and value["outcome"] == "prepared")
                value, code = command("send", {"id": "outgoing-one"})
                check("installed-host-to-independent-node-custody", code == 0 and value["outcome"] == "accepted" and value["receipt"]["delivery"] == "receiver-custody")
                received = node.inspect()["messages"]
                check("independent-receiver-preserves-opaque-bytes", len(received) == 1 and base64.b64decode(json.loads(base64.b64decode(received[0]["bodyBase64"]))["data_base64"]) == payload)
                value, code, incoming = node_send("incoming-one")
                check("independent-node-to-installed-host-custody", code == 0 and value["outcome"] == "accepted")
                index, code = command("exchanges", {})
                metadata = index["received"]["items"]
                check("incoming-custody-index-is-content-free", code == 0 and len(metadata) == 1
                      and metadata[0]["actor"] == peer_identity.actor and metadata[0]["audience"] == [host_actor]
                      and metadata[0]["bodySha256"] == hashlib.sha256(incoming).hexdigest()
                      and set(metadata[0]) == {"id","profile","actor","owner","peerAddress","operator","audience","bodySha256","expiresAt","delivery"})
                value, code = command("receive", {"limit": 1, "maxBytes": 65536})
                check("bounded-host-receive-preserves-exact-envelope", code == 0 and len(value["messages"]) == 1 and base64.b64decode(value["messages"][0]["bodyBase64"]) == incoming)
                first = value["messages"][0]
                value, code = command("receive", {"limit": 1, "maxBytes": 1024})
                check("too-small-local-page-refuses-without-progress", code != 0 and value["code"] == "too_large")
                value, code = command("receive", {})
                check("read-without-ack-redelivers-after-process-restart", code == 0 and len(value["messages"]) == 1)
                ack = {"source": peer_identity.actor, "id": "incoming-one", "bodySha256": hashlib.sha256(incoming).hexdigest()}
                value, code = command("ack", ack)
                check("local-durable-handoff-acknowledgment", code == 0 and value["outcome"] == "acknowledged" and value["duplicate"] is False)
                value, code = command("ack", ack)
                check("ack-retry-after-ignored-outcome", code == 0 and value["duplicate"] is True)
                value, code, unused = node_send("incoming-one", incoming)
                check("wire-retry-after-consumption-returns-original-receipt", code == 0 and value["receipt"]["duplicate"] is True)
                value, code = command("receive", {})
                check("wire-retry-does-not-resurrect-consumed-handoff", code == 0 and value["messages"] == [])
                prepare("lost-custody")
                node.fault("message")
                value, code = command("send", {"id": "lost-custody"})
                check("lost-custody-response-records-durable-unknown", code == 2 and value["outcome"] == "unknown" and value["uncertain"] is True)
                node.restart(crash=True)
                value, code = command("send", {"id": "lost-custody"})
                check("outbox-retry-after-peer-crash-recovers-custody", code == 0 and value["outcome"] == "accepted" and value["attempts"] == 2 and value["receipt"]["duplicate"] is True)
                prepare("uncertain-then-revoked")
                node.fault("message")
                value, code = command("send", {"id": "uncertain-then-revoked"})
                check("second-uncertain-intent-persisted", code == 2 and value["outcome"] == "unknown")
                hidden_owner.rename(owner_private)
                withdrawal = {"peer": peer_identity.actor, "id": "withdraw-host-delegation", "scope": "delegation", "targetId": "host-delegation"}
                node.fault("control")
                value, code = command("withdraw", withdrawal, admin=True)
                check("lost-withdrawal-response-remains-unknown", code == 2 and value["outcome"] == "unknown")
                node.restart(crash=True)
                value, code = command("withdraw", withdrawal, admin=True)
                check("retained-owner-withdrawal-retry-recovers-result", code == 0 and value["outcome"] == "revoked" and value["receipt"]["duplicate"] is True)
                value, code = command("send", {"id": "uncertain-then-revoked"})
                check("later-refusal-does-not-erase-earlier-uncertainty", code == 2 and value["outcome"] == "unknown" and value["lastAttempt"]["outcome"] == "rejected")
                value, code = command("send", {"id": "outgoing-one"})
                check("later-refusal-does-not-erase-known-custody", code == 0 and value["outcome"] == "accepted" and value["lastAttempt"]["outcome"] == "rejected")
                value, code = command("withdraw", {"peer": host_actor, "id": "withdraw-admission", "scope": "admission", "targetId": "host-admission"}, admin=True)
                check("recipient-owner-withdrawal-through-authenticated-http", code == 0 and value["outcome"] == "revoked")
                value, code, unused = node_send("after-admission-withdrawal")
                check("withdrawn-admission-refuses-independent-sender", code == 1 and value["code"] == "not_admitted")
                value, code = command("admit", admission, admin=True)
                check("local-admission-command-cannot-resurrect-withdrawn-id", code != 0 and value["outcome"] == "rejected")
                value, code = command("admit", {**admission, "id": "replacement-admission"}, admin=True)
                check("separate-explicit-consent-can-add-new-admission", code == 0 and value["outcome"] == "admitted")
                value, code, unused = node_send("new-consent")
                check("new-admission-accepts-without-replacing-existing-store", code == 0 and value["outcome"] == "accepted")
            finally:
                node.stop()
                if receiver is not None:
                    fixture.stop_process(receiver)
                    receiver.stdout.close()
            check("source-stable-during-installed-proof", source_hashes == {str(path.relative_to(ROOT)): sha(path) for path in source_paths})
            report["status"] = "passed"
            report["summary"] = {"passed": len(cases), "failed": 0, "skipped": 0}
    except Exception:
        report["status"] = "failed"
        report["summary"] = {"passed": sum(case["status"] == "passed" for case in cases), "failed": max(1, sum(case["status"] == "failed" for case in cases)), "skipped": 0}
        raise
    finally:
        report["durationMs"] = int((time.monotonic() - started) * 1000)
        report["completedAt"] = fixture.utc(int(time.time()))
        destination.write_text(json.dumps(report, indent=2) + "\n")
    print("Installed direct host: " + str(len(cases)) + " cases passed, no failures or skips", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--report", required=True, type=Path)
    arguments = parser.parse_args()
    report = arguments.report.resolve()
    require(not report.is_relative_to(ROOT) and not report.exists(), "Use a new report path outside the repository")
    report.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.umask(0o077)
    try:
        verify(report)
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError, fixture.CheckFailure) as error:
        print(str(error) if isinstance(error, RuntimeError) else "Installed direct host proof failed; private output withheld", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(143))
    raise SystemExit(main())
