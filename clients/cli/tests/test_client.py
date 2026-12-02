import contextlib
import hashlib
import http.server
import io
import json
import os
import pathlib
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from cayapa_cli.client import Client, check_capabilities, parse_endpoint, read_token
from cayapa_cli.jsonio import MAX_INPUT_BYTES, ClientError, decode_json, encode_request, read_bounded
from cayapa_cli.main import command_request, parser


TOKEN = "test-only-placeholder"
CAPABILITIES = {
    "protocolVersion": "0.2",
    "capabilities": {"content": {"encodings": ["utf-8", "base64"], "maxEnvelopeBytes": 8192}},
    "future": {"accepted": True},
}
SUCCESS = {"ok": True, "value": {"id": "result"}, "requestId": "test-request"}


def json_reply(value, status=200):
    data = json.dumps(value, ensure_ascii=True).encode("utf-8")
    return status, {"Content-Type": "application/json", "Content-Length": str(len(data))}, [data]


@contextlib.contextmanager
def operator(responder):
    requests = []

    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            pass

        def do_GET(self):
            self.handle_operation()

        def do_POST(self):
            self.handle_operation()

        def handle_operation(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            record = {"method": self.command, "path": self.path, "headers": dict(self.headers), "body": data}
            requests.append(record)
            try:
                status, headers, chunks = responder(record)
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Connection", "close")
                self.end_headers()
                for chunk in chunks:
                    self.wfile.write(chunk)
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=1)


class Adr0025CredentialAndTransportTests(unittest.TestCase):
    def test_only_secure_origin_or_explicit_loopback_is_accepted(self):
        for value in ("https://operator.example", "https://operator.example:8443/", "http://localhost:8787", "http://127.0.0.2", "http://[::1]:8787"):
            with self.subTest(value=value):
                self.assertIsNotNone(parse_endpoint(value))
        for value in (
            None, "", "http://operator.example", "http://127.0.0.1.example", "ftp://localhost", "https://token@operator.example",
            "https://operator.example/path", "https://operator.example?", "https://operator.example#", "https://operator.example\n",
            "http://[::1%25lo]", "https://operator.example:99999", "https://operator.example\\@localhost",
        ):
            with self.subTest(value=value), self.assertRaises(ClientError):
                parse_endpoint(value)

    def test_credential_sources_are_exclusive_and_never_repair_header_data(self):
        self.assertEqual(read_token({"CAYAPA_TOKEN": TOKEN}), TOKEN)
        for environment in (
            {}, {"CAYAPA_TOKEN": ""}, {"CAYAPA_TOKEN": TOKEN, "CAYAPA_TOKEN_FILE": "unused"},
            {"CAYAPA_TOKEN": TOKEN + "\n"}, {"CAYAPA_TOKEN": "with space"}, {"CAYAPA_TOKEN": "x" * 4097},
            {"CAYAPA_TOKEN": "nonascii-\u00e9"},
        ):
            with self.subTest(keys=list(environment)), self.assertRaises(ClientError) as error:
                read_token(environment)
            self.assertNotIn(TOKEN, str(error.exception))

    @unittest.skipUnless(os.name == "posix", "POSIX protected-file behavior")
    def test_protected_file_requires_private_regular_nonsymlink_owned_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "credential"
            path.write_bytes((TOKEN + "\r\n").encode("ascii"))
            path.chmod(0o600)
            self.assertEqual(read_token({"CAYAPA_TOKEN_FILE": str(path)}), TOKEN)
            path.chmod(0o644)
            with self.assertRaises(ClientError):
                read_token({"CAYAPA_TOKEN_FILE": str(path)})
            path.chmod(0o600)
            link = pathlib.Path(directory) / "link"
            link.symlink_to(path)
            with self.assertRaises(ClientError):
                read_token({"CAYAPA_TOKEN_FILE": str(link)})
            with self.assertRaises(ClientError):
                read_token({"CAYAPA_TOKEN_FILE": directory})
            path.write_bytes(b"x" * 4097)
            with self.assertRaises(ClientError):
                read_token({"CAYAPA_TOKEN_FILE": str(path)})

    def test_https_uses_verified_system_context(self):
        contexts = []

        def connection(*args, **kwargs):
            contexts.append(kwargs["context"])
            raise OSError

        with patch("cayapa_cli.client.http.client.HTTPSConnection", side_effect=connection):
            with self.assertRaises(ClientError):
                Client(parse_endpoint("https://operator.example"), TOKEN).call("whoami", {})
        self.assertTrue(contexts[0].check_hostname)
        self.assertEqual(contexts[0].verify_mode, ssl.CERT_REQUIRED)

    def test_redirect_never_forwards_authority(self):
        def responder(record):
            return 307, {"Location": "https://other.example/collect", "Content-Length": "0"}, []

        with operator(responder) as (url, requests):
            with self.assertRaises(ClientError) as error:
                Client(parse_endpoint(url), TOKEN).call("whoami", {})
        self.assertEqual(error.exception.code, "client_redirect")
        self.assertEqual(len(requests), 1)

    def test_socket_deadline_cuts_off_trickled_response_without_retry(self):
        def chunks():
            for _ in range(20):
                time.sleep(0.025)
                yield b" "

        with operator(lambda record: (200, {"Content-Type": "application/json"}, chunks())) as (url, requests):
            started = time.monotonic()
            with self.assertRaises(ClientError) as error:
                Client(parse_endpoint(url), TOKEN, timeout=0.12).call("whoami", {})
            elapsed = time.monotonic() - started
        self.assertEqual(error.exception.code, "client_timeout")
        self.assertLess(elapsed, 0.45)
        self.assertEqual(len(requests), 1)


class HttpBindingBoundaryTests(unittest.TestCase):
    def test_capabilities_are_unauthenticated_and_opaque_send_preserves_exact_arguments(self):
        arguments = {
            "conversation": "Opaque/ID:É", "intentKey": "literal-key",
            "content": {"mediaType": "application/json", "encoding": "utf-8", "data": "  café e\u0301\n{not json}\u2028", "fallback": "  summary\n"},
        }
        result = {**SUCCESS, "metadataUnavailable": True, "future": ["extension"]}
        with operator(lambda record: json_reply(CAPABILITIES if record["path"] == "/capabilities" else result)) as (url, requests):
            observed = Client(parse_endpoint(url), TOKEN).call("send", arguments)
        self.assertEqual(observed, result)
        self.assertEqual([item["path"] for item in requests], ["/capabilities", "/v0/send"])
        self.assertNotIn("Authorization", requests[0]["headers"])
        self.assertEqual(requests[1]["headers"]["Authorization"], "Bearer " + TOKEN)
        self.assertEqual(json.loads(requests[1]["body"]), arguments)

    def test_driver_validation_vectors_reach_operator_without_repairs(self):
        arguments = {"conversation": "c", "intentKey": "k", "text": None, "content": {"encoding": "hex", "data": "\ud800", "execute": True}, "unknown": 1}
        failure = {"ok": False, "error": {"code": "invalid", "message": "invalid", "retryable": False}, "requestId": "r"}
        with operator(lambda record: json_reply(CAPABILITIES) if record["path"] == "/capabilities" else json_reply(failure, 400)) as (url, requests):
            observed = Client(parse_endpoint(url), TOKEN).call("send", arguments)
        self.assertEqual(observed, failure)
        self.assertEqual(json.loads(requests[1]["body"]), arguments)

    def test_unsupported_capabilities_stop_send_without_text_fallback(self):
        document = {"protocolVersion": "0.2", "capabilities": {"content": {"encodings": ["utf-8"], "maxEnvelopeBytes": 8192}}}
        with operator(lambda record: json_reply(document)) as (url, requests):
            with self.assertRaises(ClientError) as error:
                Client(parse_endpoint(url), TOKEN).call("send", {"conversation": "c", "intentKey": "k", "content": {"mediaType": "x/y", "encoding": "base64", "data": ""}})
        self.assertEqual(error.exception.code, "client_capabilities")
        self.assertEqual(len(requests), 1)

    def test_binding_error_without_optional_fields_survives(self):
        value = {"ok": False, "error": {"code": "unauthorized", "message": "unauthorized"}}
        with operator(lambda record: json_reply(value, 401)) as (url, requests):
            result = Client(parse_endpoint(url), TOKEN).call("whoami", {})
        self.assertEqual(result, value)
        self.assertEqual(len(requests), 1)

    def test_outer_success_is_authoritative_and_unknown_metadata_survives(self):
        value = {"ok": True, "value": {"ok": True, "acknowledged": 1, "skipped": []}, "requestId": "r", "future": {"field": 1}}
        with operator(lambda record: json_reply(value)) as (url, requests):
            result = Client(parse_endpoint(url), TOKEN).call("acknowledge", {"contribution": "id"})
        self.assertEqual(result, value)
        self.assertEqual(len(requests), 1)

    def test_invalid_envelopes_and_intermediary_bodies_are_not_success(self):
        for body, status, media_type in (
            (b'{"value":{"ok":true}}', 200, "application/json"),
            (b'{"ok":1,"value":{},"requestId":"r"}', 200, "application/json"),
            (b'{"ok":true,"value":{},"requestId":"r"}', 500, "application/json"),
            (b'{"ok":false,"error":{"code":"invalid","message":"bad"}}', 200, "application/json"),
            (TOKEN.encode("ascii"), 502, "text/html"),
            (b'{"ok":true,"ok":false}', 200, "application/json"),
        ):
            with self.subTest(status=status, media_type=media_type):
                with operator(lambda record: (status, {"Content-Type": media_type, "Content-Length": str(len(body))}, [body])) as (url, requests):
                    with self.assertRaises(ClientError) as error:
                        Client(parse_endpoint(url), TOKEN).call("whoami", {})
                self.assertNotIn(TOKEN, str(error.exception))
                self.assertEqual(len(requests), 1)

    def test_response_bound_handles_declared_streamed_chunked_and_truncated_bodies(self):
        for headers, chunks, code in (
            ({"Content-Length": "1000"}, [b" " * 1000], "client_response_limit"),
            ({}, [b" " * 1000], "client_response_limit"),
            ({"Transfer-Encoding": "chunked"}, [b"3e8\r\n" + b" " * 1000 + b"\r\n0\r\n\r\n"], "client_response_limit"),
            ({"Content-Length": "50"}, [b"{}"], "client_response"),
        ):
            with self.subTest(headers=headers):
                with operator(lambda record: (200, {"Content-Type": "application/json", **headers}, chunks)) as (url, requests):
                    with self.assertRaises(ClientError) as error:
                        Client(parse_endpoint(url), TOKEN, max_response_bytes=100).call("whoami", {})
                self.assertEqual(error.exception.code, code)


class Adr0025StatelessCommandTests(unittest.TestCase):
    def test_adr0029_page_checks_capability_preserves_cursor_and_refuses_misleading_results(self):
        advertised = {**CAPABILITIES, "capabilities": {**CAPABILITIES["capabilities"], "collectionPage": {
            "version": "1", "maxItems": 50, "maxValueBytes": 65536, "cursorMaxAgeMs": 86400000,
            "collections": ["contributions"],
        }}}
        page = {"version": "1", "collection": "contributions", "receiptProjection": "separate", "items": [{"id": "message", "text": "exact"}],
                "next": "opaque-cursor", "omitted": {"more": True, "reason": "limit"}}
        result = {"ok": True, "value": page, "requestId": "page-request"}
        with operator(lambda record: json_reply(advertised if record["path"] == "/capabilities" else result)) as (url, requests):
            command = self.run_command(["page", "contributions", "--conversation", "room", "--cursor", "prior-cursor", "--limit", "1"], url)
        self.assertEqual(command.returncode, 0)
        self.assertEqual(json.loads(command.stdout), result)
        self.assertNotIn("Authorization", requests[0]["headers"])
        self.assertEqual(json.loads(requests[1]["body"]), {"collection": "contributions", "limit": 1, "conversation": "room", "cursor": "prior-cursor"})
        with operator(lambda record: json_reply(CAPABILITIES)) as (url, requests):
            command = self.run_command(["page", "contributions", "--conversation", "room"], url)
        self.assertEqual(command.returncode, 2)
        self.assertEqual(len(requests), 1)
        self.assertEqual(json.loads(command.stdout)["error"]["code"], "client_capabilities")
        for changed in ({"next": None}, {"receiptProjection": "inline"}, {"items": [{"receivedBy": []}]}, {"items": [{"text": "x" * 65536}]}):
            with self.subTest(changed=list(changed)):
                bad = {**result, "value": {**page, **changed}}
                with operator(lambda record: json_reply(advertised if record["path"] == "/capabilities" else bad)) as (url, requests):
                    with self.assertRaises(ClientError) as error:
                        Client(parse_endpoint(url), TOKEN).call("collection_page", {"collection": "contributions", "conversation": "room"})
                self.assertEqual(error.exception.code, "client_response")

    def test_explicit_intent_cursor_and_participant_allowlist_precede_network(self):
        client = Client(parse_endpoint("https://operator.example"), TOKEN)
        for operation, arguments in (("send", {"text": "x"}), ("inbox", {}), ("enroll_agent", {}), ("invite", {}), ("send", [])):
            with self.subTest(operation=operation), self.assertRaises(ClientError):
                client.call(operation, arguments)
        with self.assertRaises(ClientError):
            Client(parse_endpoint("https://operator.example"), TOKEN, timeout=1).call("inbox", {"after": 0, "waitSeconds": 25})

    def test_json_boundaries_reject_duplicate_nonfinite_utf8_and_oversize_input(self):
        for data in (b'{"x":1,"x":2}', b'{"x":NaN}', b'{"x":Infinity}', b'{"x":1e999}', b'"\xff"', b'{}{}'):
            with self.subTest(data=data), self.assertRaises(ClientError):
                decode_json(data)
        with self.assertRaises(ClientError):
            read_bounded(io.BytesIO(b" " * (MAX_INPUT_BYTES + 1)))
        with self.assertRaises(ClientError):
            encode_request({"text": "x" * 65536})

    def test_file_commands_preserve_newlines_unicode_and_binary(self):
        binary = b"\x00\x01\xff\r\n"
        options = parser().parse_args(["send", "--conversation", "c", "--intent-key", "k", "--data-file", "-", "--media-type", "application/octet-stream"])
        operation, arguments = command_request(options, io.BytesIO(binary))
        self.assertEqual(operation, "send")
        self.assertEqual(arguments["content"]["data"], "AAH/DQo=")
        text = "  e\u0301 é\r\n"
        options = parser().parse_args(["send", "--conversation", "c", "--intent-key", "k", "--text-file", "-"])
        self.assertEqual(command_request(options, io.BytesIO(text.encode("utf-8")))[1]["text"], text)
        options = parser().parse_args(["send", "--conversation", "c", "--intent-key", "k", "--content-json", "-"])
        content = {"data": "literal", "mediaType": "text/plain", "encoding": "utf-8", "unknown": True}
        self.assertEqual(command_request(options, io.BytesIO(json.dumps(content).encode("utf-8")))[1]["content"], content)

    def run_command(self, arguments, url, data="", **extra_env):
        environment = {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": str(pathlib.Path(__file__).resolve().parents[1] / "src"), "CAYAPA_URL": url, "CAYAPA_TOKEN": TOKEN, **extra_env}
        return subprocess.run([sys.executable, "-m", "cayapa_cli", *arguments], input=data, text=True, capture_output=True, env=environment, timeout=5)

    def test_named_join_reuses_one_private_identity_across_processes_and_isolates_siblings(self):
        approved = {}
        def respond(request):
            payload = json.loads(request["body"])
            credential = request["headers"]["Authorization"].removeprefix("Bearer ")
            if request["path"] == "/v0/whoami":
                actor = approved[hashlib.sha256(credential.encode()).hexdigest()]
                return json_reply({**SUCCESS, "value": {"actor": {"id": actor}}})
            self.assertEqual(request["path"], "/v0/request_session_join")
            if credential != TOKEN:
                actor = approved[hashlib.sha256(credential.encode()).hexdigest()]
                self.assertNotIn("sessionKeyHash", payload)
                return json_reply({**SUCCESS, "value": {"status": "joined", "actorId": actor, "conversation": "canonical-room"}})
            if "sessionKeyHash" not in payload:
                return json_reply({**SUCCESS, "value": {"status": "joined", "actorId": "configured-actor", "conversation": "parent-room"}})
            key = payload["sessionKeyHash"]
            result = {"status": "joined", "actorId": approved[key]} if key in approved else {"status": "pending"}
            return json_reply({**SUCCESS, "value": result})
        with tempfile.TemporaryDirectory() as directory, operator(respond) as (url, requests):
            env = {"XDG_STATE_HOME": directory, "CODEX_THREAD_ID": "first"}
            args = ["join", "--name", "Review", "--conversation", "#field"]
            def run(command, extra):
                return self.run_command(command, url, **{**env, **extra})
            self.assertEqual(run(["whoami"], {}).returncode, 2)
            self.assertFalse(requests)
            first = run(args, {})
            self.assertEqual(json.loads(first.stdout)["value"]["status"], "pending")
            first_request = json.loads(requests[-1]["body"])
            self.assertEqual(run(["whoami"], {}).returncode, 2)
            self.assertEqual(len(requests), 1)
            self.assertEqual(run(args, {}).returncode, 0)
            self.assertEqual(json.loads(requests[-1]["body"]), first_request)
            self.assertEqual(run(args, {"CODEX_THREAD_ID": "second"}).returncode, 0)
            second_request = json.loads(requests[-1]["body"])
            self.assertNotEqual(first_request["sessionKeyHash"], second_request["sessionKeyHash"])
            self.assertNotEqual(first_request["intentKey"], second_request["intentKey"])
            approved[first_request["sessionKeyHash"]] = "actor-first"
            admitted = json.loads(run(args, {}).stdout)["value"]
            self.assertEqual(admitted["status"], "joined")
            self.assertEqual(admitted["conversation"], "canonical-room")
            self.assertEqual(json.loads(run(["whoami"], {}).stdout)["value"]["actor"]["id"], "actor-first")
            for command in (["--as-current", *args], [*args, "--as-current"]):
                explicit = json.loads(run(command, {}).stdout)
                self.assertEqual(explicit["value"]["actorId"], "configured-actor")
                self.assertEqual(requests[-1]["headers"]["Authorization"], "Bearer " + TOKEN)
            before = len(requests)
            self.assertEqual(run(["--session", "first", *args, "--as-current"], {}).returncode, 2)
            self.assertEqual(len(requests), before)
            self.assertEqual(run(["whoami"], {"CODEX_THREAD_ID": "second"}).returncode, 2)
            self.assertEqual(run(["whoami"], {"CAYAPA_TOKEN": "different-parent"}).returncode, 2)
            files = list(pathlib.Path(directory).rglob("*.json"))
            self.assertEqual(len(files), 2)
            for path in files:
                self.assertEqual(path.stat().st_mode & 0o077, 0)
                secret = json.loads(path.read_text())["token"]
                self.assertNotIn(secret, first.stdout + first.stderr)
                self.assertNotIn(secret.encode(), requests[0]["body"])

    def test_restart_reuses_uncertain_replacement_and_restores_original_on_definitive_rejection(self):
        calls = []
        def respond(record):
            value = json.loads(record["body"])
            calls.append(value)
            if len(calls) == 2:
                return (502, {"Content-Type": "text/plain"}, [b"temporarily unavailable"])
            if len(calls) == 4:
                return json_reply({"ok": False, "error": {"code": "conflict", "message": "Already approved"}}, 409)
            return json_reply({**SUCCESS, "value": {"status": "declined" if len(calls) == 1 else "pending"}})
        with tempfile.TemporaryDirectory() as directory, operator(respond) as (url, requests):
            env = {"CODEX_THREAD_ID": "this-chat", "XDG_STATE_HOME": directory}
            def join(name, restart=False):
                args = ["join", "--conversation", "#channel", "--name", name]
                return self.run_command(args + (["--new-request"] if restart else []), url, **env)
            self.assertEqual(json.loads(join("Original").stdout)["value"]["status"], "declined")
            self.assertEqual(join("Corrected", True).returncode, 2)
            self.assertEqual(join("Corrected").returncode, 0)
            self.assertEqual(calls[1], calls[2])
            self.assertEqual(calls[0]["intentKey"], calls[1]["supersedesIntentKey"])
            self.assertNotEqual(calls[0]["intentKey"], calls[1]["intentKey"])
            self.assertEqual(calls[0]["sessionKeyHash"], calls[1]["sessionKeyHash"])
            self.assertEqual(join("Third", True).returncode, 1)
            self.assertEqual(join("Corrected").returncode, 0)
            self.assertEqual(calls[2], calls[4])

    def test_join_code_uses_stdin_and_current_work_session_can_request_without_a_code(self):
        with operator(lambda record: json_reply(SUCCESS)) as (url, requests):
            code = "cyj_testonly"
            response = self.run_command(["join", "--code-stdin"], url, code + "\n")
            self.assertEqual(response.returncode, 0)
            self.assertEqual(json.loads(requests[-1]["body"]), {"code": code})
            self.assertEqual(requests[-1]["path"], "/v0/join_with_code")
            self.assertNotIn(code, response.stdout + response.stderr)
            args = ["join", "--as-current", "--name", "Existing work", "--conversation", "#field"]
            self.assertEqual(self.run_command(args, url).returncode, 0)
            request = json.loads(requests[-1]["body"])
            self.assertEqual(requests[-1]["path"], "/v0/request_session_join")
            self.assertEqual(set(request), {"name", "conversation", "intentKey"})
            self.assertEqual(self.run_command(args, url).returncode, 0)
            self.assertEqual(request, json.loads(requests[-1]["body"]))

    def test_driver_emits_one_json_object_for_success_operator_error_and_local_error(self):
        failure = {"ok": False, "error": {"code": "unauthorized", "message": "invalid credential"}}
        for response, status, expected_exit in ((SUCCESS, 200, 0), (failure, 401, 1)):
            with self.subTest(expected_exit=expected_exit):
                with operator(lambda record: json_reply(response, status)) as (url, requests):
                    completed = self.run_command(["call"], url, '{"operation":"whoami","arguments":{}}')
                self.assertEqual(completed.returncode, expected_exit)
                self.assertEqual(json.loads(completed.stdout), response)
                self.assertEqual(completed.stderr, "")
                self.assertEqual(len(requests), 1)
        completed = self.run_command(["call"], "https://operator.example", '{"operation":"whoami","arguments":{},"token":"secret"}')
        self.assertEqual(completed.returncode, 2)
        self.assertEqual(json.loads(completed.stdout)["source"], "client")
        self.assertEqual(completed.stderr, "")

    def test_parser_never_echoes_rejected_credential_argument(self):
        completed = self.run_command(["whoami", "--token", TOKEN], "https://operator.example")
        self.assertEqual(completed.returncode, 2)
        self.assertNotIn(TOKEN, completed.stdout + completed.stderr)
        self.assertFalse(json.loads(completed.stdout)["ok"])

    def test_capabilities_command_needs_no_credential_and_sends_no_authorization(self):
        with operator(lambda record: json_reply(CAPABILITIES)) as (url, requests):
            environment = {"PATH": os.environ.get("PATH", ""), "PYTHONPATH": str(pathlib.Path(__file__).resolve().parents[1] / "src"), "CAYAPA_URL": url}
            completed = subprocess.run([sys.executable, "-m", "cayapa_cli", "capabilities"], env=environment, text=True, capture_output=True, timeout=5)
        self.assertEqual(completed.returncode, 0)
        self.assertEqual(json.loads(completed.stdout), {"ok": True, "value": CAPABILITIES})
        self.assertNotIn("Authorization", requests[0]["headers"])


if __name__ == "__main__":
    unittest.main()
