import http.client
import ipaddress
import json
import math
import os
import re
import socket
import ssl
import stat
import threading
import time
from dataclasses import dataclass
from urllib.parse import urlsplit

from .owner_inbox import OPERATIONS as OWNER_INBOX_OPERATIONS
from .jsonio import ClientError, decode_json, encode_request


OPERATIONS = (
    frozenset(
        {
            "capabilities",
            "whoami",
            "send",
            "read",
            "inbox",
            "acknowledge",
            "retract",
            "list_conversations",
            "join_with_code",
            "request_session_join",
            "list_members",
            "collection_page",
            "surface_admissions",
            "accept_invitation",
            "decline_invitation",
            "surface_inbox",
            "list_exchanges",
            "inspect_thread",
            "send_reviewed",
            "stage_message",
            "create_conversation",
            "create_agent_conversation",
            "get_creation_grant",
            "list_drafts",
            "review_draft",
            "reject_draft",
            "pending_session_joins",
            "review_session_join",
            "approve_session_join",
            "decline_session_join",
        }
    )
    | OWNER_INBOX_OPERATIONS
)
DEFAULT_TIMEOUT = 30.0
DEFAULT_RESPONSE_BYTES = 1048576
MAX_RESPONSE_BYTES = 16777216
MAX_TOKEN_BYTES = 4096
COLLECTIONS = frozenset({"creation_targets", "agents", "conversations", "members", "invitations", "connections", "subscriptions", "receipts", "contributions", "inbox"})


@dataclass(frozen=True)
class Endpoint:
    scheme: str
    hostname: str
    port: int


def parse_endpoint(value):
    if not isinstance(value, str) or not value or any(ord(c) <= 32 or ord(c) == 127 for c in value):
        raise ClientError("client_configuration", "Set CAYAPA_URL to an HTTPS operator origin.")
    try:
        parts = urlsplit(value)
        hostname = parts.hostname
        port = parts.port
    except ValueError:
        raise ClientError("client_configuration", "CAYAPA_URL is not a valid operator origin.") from None
    if (
        parts.scheme not in {"https", "http"}
        or not hostname
        or parts.username is not None
        or parts.password is not None
        or parts.path not in {"", "/"}
        or "?" in value
        or "#" in value
        or "%" in parts.netloc
        or "\\" in parts.netloc
        or (port is not None and not 1 <= port <= 65535)
    ):
        raise ClientError(
            "client_configuration",
            "CAYAPA_URL must be an origin without credentials, path, query, or fragment.",
        )
    try:
        hostname = hostname.encode("idna").decode("ascii")
    except UnicodeError:
        raise ClientError("client_configuration", "CAYAPA_URL has an invalid host.") from None
    if parts.scheme == "http" and hostname != "localhost":
        try:
            loopback = ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise ClientError("client_configuration", "HTTP is allowed only for explicit loopback development origins.")
    return Endpoint(parts.scheme, hostname, port or (443 if parts.scheme == "https" else 80))


def read_token(environment):
    direct = environment.get("CAYAPA_TOKEN")
    path = environment.get("CAYAPA_TOKEN_FILE")
    if direct is not None and path is not None:
        raise ClientError("client_configuration", "Set exactly one of CAYAPA_TOKEN and CAYAPA_TOKEN_FILE.")
    if path is not None:
        if not path or os.name != "posix" or not hasattr(os, "O_NOFOLLOW"):
            raise ClientError("client_configuration", "A protected token file requires POSIX ownership and no-follow checks.")
        descriptor = None
        try:
            descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            metadata = os.fstat(descriptor)
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.geteuid() or metadata.st_mode & 0o077:
                raise ClientError("client_configuration", "The token file must be a private regular file owned by the current user (mode 0600 or 0400).")
            with os.fdopen(descriptor, "rb") as stream:
                descriptor = None
                raw = stream.read(MAX_TOKEN_BYTES + 3)
            if raw.endswith(b"\r\n"):
                raw = raw[:-2]
            elif raw.endswith(b"\n"):
                raw = raw[:-1]
            direct = raw.decode("ascii")
        except (OSError, UnicodeError):
            raise ClientError("client_configuration", "The protected token file could not be read safely.") from None
        finally:
            if descriptor is not None:
                os.close(descriptor)
    if not isinstance(direct, str) or not direct:
        raise ClientError("client_configuration", "Set CAYAPA_TOKEN or CAYAPA_TOKEN_FILE to the participant credential.")
    if len(direct) > MAX_TOKEN_BYTES or any(ord(c) < 33 or ord(c) > 126 for c in direct):
        raise ClientError("client_configuration", "The credential must contain at most 4096 visible ASCII bytes without whitespace.")
    return direct


def check_capabilities(value, encoding=None):
    try:
        content = value["capabilities"]["content"]
        encodings = content["encodings"]
        maximum = content["maxEnvelopeBytes"]
        valid = (
            value["protocolVersion"] == "0.2"
            and isinstance(encodings, list)
            and bool(encodings)
            and all(isinstance(item, str) for item in encodings)
            and isinstance(maximum, int)
            and not isinstance(maximum, bool)
            and maximum == 8192
        )
    except (KeyError, TypeError):
        valid = False
    if not valid:
        raise ClientError("client_capabilities", "The operator did not advertise the Cayapa 0.2 content contract.")
    if encoding in {"utf-8", "base64"} and encoding not in encodings:
        raise ClientError("client_capabilities", "The operator did not advertise the requested content encoding.")


def check_collection_capabilities(value, collection):
    try:
        offered = value["capabilities"]["collectionPage"]
        valid = (
            value["protocolVersion"] == "0.2"
            and offered["version"] == "1"
            and type(offered["maxItems"]) is int and offered["maxItems"] == 50
            and type(offered["maxValueBytes"]) is int and offered["maxValueBytes"] == 65536
            and type(offered["cursorMaxAgeMs"]) is int and offered["cursorMaxAgeMs"] == 86400000
            and isinstance(offered["collections"], list) and collection in offered["collections"]
        )
    except (KeyError, TypeError):
        valid = False
    if not valid:
        raise ClientError("client_capabilities", "The operator did not advertise collection_page version 1 for this collection; no legacy fallback was attempted.")


def check_collection_result(value, arguments):
    try:
        collection = arguments["collection"]
        limit = arguments.get("limit", 50)
        items = value["items"]
        next_cursor = value["next"]
        omitted = value["omitted"]
        valid = (
            value["version"] == "1" and value["collection"] == collection
            and isinstance(items, list) and len(items) <= limit
            and len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8", errors="backslashreplace")) <= 65536
            and all(isinstance(item, dict) for item in items)
        )
        if next_cursor is None:
            valid = valid and omitted is None
        else:
            valid = valid and isinstance(next_cursor, str) and 1 <= len(next_cursor) <= 2048 and next_cursor.isascii()
            valid = valid and isinstance(omitted, dict) and omitted.get("more") is True and omitted.get("reason") in {"limit", "bytes"}
        if collection in {"contributions", "inbox"}:
            valid = valid and value["receiptProjection"] == "separate" and all("receivedBy" not in item for item in items)
    except (KeyError, TypeError, ValueError, UnicodeError):
        valid = False
    if not valid:
        raise ClientError("client_response", "The operator returned an invalid or oversized collection page; no continuation was accepted.")


class Client:
    def __init__(self, endpoint, token=None, timeout=DEFAULT_TIMEOUT, max_response_bytes=DEFAULT_RESPONSE_BYTES):
        if not isinstance(timeout, (int, float)) or isinstance(timeout, bool) or not math.isfinite(timeout) or not 0 < timeout <= 300:
            raise ClientError("client_configuration", "Timeout must be greater than zero and at most 300 seconds.")
        if not isinstance(max_response_bytes, int) or isinstance(max_response_bytes, bool) or not 1 <= max_response_bytes <= MAX_RESPONSE_BYTES:
            raise ClientError("client_configuration", "The response guard must be from 1 to 16777216 bytes.")
        self.mcp_path = "/mcp"
        self.app_session = None
        self.endpoint = endpoint
        self.token = token
        self.timeout = timeout
        self.max_response_bytes = max_response_bytes

    def call(self, operation, arguments):
        if not isinstance(operation, str) or operation not in OPERATIONS:
            raise ClientError("client_input", "Only documented participant operations and capabilities are allowed.")
        if not isinstance(arguments, dict):
            raise ClientError("client_input", "Operation arguments must be a JSON object.")
        if operation == "capabilities":
            if arguments:
                raise ClientError("client_input", "Capabilities takes an empty argument object.")
            return self._request("GET", "/capabilities", None, capabilities=True)
        if not self.token:
            raise ClientError("client_configuration", "A participant credential is required for this operation.")
        if operation == "send" and "intentKey" not in arguments:
            raise ClientError("client_input", "Send requires a caller-supplied intentKey retained across retries.")
        if operation == "inbox" and "after" not in arguments:
            raise ClientError("client_input", "Inbox requires an explicit after cursor; use 0 for deliberate initial replay.")
        if operation == "inbox":
            wait = arguments.get("waitSeconds")
            if isinstance(wait, (int, float)) and not isinstance(wait, bool) and wait > 0 and self.timeout <= min(wait, 25):
                raise ClientError("client_configuration", "Timeout must exceed the requested inbox wait, which is capped at 25 seconds.")
        body = encode_request(arguments)
        if operation == "collection_page":
            if not isinstance(arguments.get("collection"), str) or arguments["collection"] not in COLLECTIONS:
                raise ClientError("client_input", "Choose a documented collection.")
            if "limit" in arguments and (type(arguments["limit"]) is not int or not 1 <= arguments["limit"] <= 50):
                raise ClientError("client_input", "Page limit must be an integer from 1 to 50.")
            capabilities = self._request("GET", "/capabilities", None, capabilities=True)
            if capabilities["ok"] is not True:
                return capabilities
            check_collection_capabilities(capabilities["value"], arguments["collection"])
            result = self._request("POST", "/v0/collection_page", body)
            if result["ok"]:
                check_collection_result(result["value"], arguments)
            return result
        if operation in {"send","send_reviewed"} and "content" in arguments:
            capabilities = self._request("GET", "/capabilities", None, capabilities=True)
            if capabilities["ok"] is not True:
                return capabilities
            content = arguments["content"]
            encoding = content.get("encoding") if isinstance(content, dict) else None
            check_capabilities(capabilities["value"], encoding if isinstance(encoding, str) else None)
        return self._request("POST", "/v0/" + operation, body)

    def mcp_rpc(self, message, headers):
        if not self.token:
            raise ClientError("client_configuration", "A participant credential is required for MCP.")
        allowed = {"mcp-protocol-version", "mcp-method", "mcp-name"}
        if not isinstance(headers, dict) or any(name.lower() not in allowed for name in headers):
            raise ClientError("client_input", "Unsupported MCP transport header.")
        return self._request("POST", self.mcp_path, encode_request(message), mcp=(message, headers))

    def _request(self, method, path, body, capabilities=False, mcp=None):
        deadline = time.monotonic() + self.timeout
        expired = threading.Event()
        active_sockets = []
        connection = None
        watchdog = None
        try:
            if self.endpoint.scheme == "https":
                connection = http.client.HTTPSConnection(
                    self.endpoint.hostname,
                    self.endpoint.port,
                    timeout=self.timeout,
                    context=ssl.create_default_context(),
                )
            else:
                connection = http.client.HTTPConnection(self.endpoint.hostname, self.endpoint.port, timeout=self.timeout)

            def expire():
                expired.set()
                for active_socket in active_sockets:
                    try:
                        active_socket.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
                    active_socket.close()

            watchdog = threading.Timer(self.timeout, expire)
            watchdog.daemon = True
            watchdog.start()
            connection.connect()
            active_sockets.append(connection.sock)
            if expired.is_set():
                raise TimeoutError
            if self.endpoint.scheme == "http" and not ipaddress.ip_address(connection.sock.getpeername()[0]).is_loopback:
                raise ClientError("client_configuration", "A loopback HTTP origin resolved to a non-loopback peer.")
            headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
            if method == "POST":
                headers["Authorization"] = "Bearer " + self.token
                headers["Content-Type"] = "application/json"
            if mcp is not None:
                headers["Accept"] = "application/json, text/event-stream"
                headers.update(mcp[1])
                if self.app_session:
                    headers["Mcp-Session-Id"] = self.app_session
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            if 300 <= response.status < 400:
                raise ClientError("client_redirect", "The operator returned a redirect; no redirect was followed.")
            data = self._read_response(response, connection, deadline)
            if expired.is_set():
                raise TimeoutError
            if mcp is not None:
                result = self._normalize_rpc(response, data, mcp[0])
                if mcp[0].get("method") == "initialize":
                    self.app_session = response.headers.get("Mcp-Session-Id")
                return result
            return self._normalize_response(response, data, capabilities)
        except ClientError:
            raise
        except (TimeoutError, socket.timeout):
            raise ClientError("client_timeout", "The request timed out; send acceptance may be uncertain. Reuse the original intentKey and unchanged send.") from None
        except (OSError, http.client.HTTPException, ValueError):
            if expired.is_set():
                raise ClientError("client_timeout", "The request timed out; send acceptance may be uncertain. Reuse the original intentKey and unchanged send.") from None
            raise ClientError("client_transport", "The request failed at the transport boundary; send acceptance may be uncertain. Reuse the original intentKey and unchanged send.") from None
        finally:
            if watchdog is not None:
                watchdog.cancel()
            if connection is not None:
                connection.close()

    def _read_response(self, response, connection, deadline):
        lengths = response.headers.get_all("Content-Length", [])
        transfer = response.headers.get("Transfer-Encoding", "").lower()
        if len(lengths) > 1 or (transfer and lengths) or transfer not in {"", "chunked"}:
            raise ClientError("client_response", "The response has ambiguous HTTP framing.")
        if lengths:
            if not re.fullmatch(r"[0-9]+", lengths[0]):
                raise ClientError("client_response", "The response has an invalid content length.")
            if int(lengths[0]) > self.max_response_bytes:
                raise ClientError("client_response_limit", "The response exceeds the configured byte guard; no partial result was returned.")
        if response.headers.get("Content-Encoding", "identity").lower() != "identity":
            raise ClientError("client_response", "Compressed responses are not supported; identity encoding was requested.")
        chunks = []
        size = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            if connection.sock is not None:
                connection.sock.settimeout(remaining)
            chunk = response.read1(min(65536, self.max_response_bytes - size + 1))
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
            if size > self.max_response_bytes:
                raise ClientError("client_response_limit", "The response exceeds the configured byte guard; no partial result was returned.")
        if lengths and size != int(lengths[0]):
            raise ClientError("client_response", "The response ended before its declared content length.")
        return b"".join(chunks)

    def _normalize_rpc(self, response, data, message):
        if response.status == 401:
            raise ClientError("client_unauthorized", "The operator refused this MCP credential.")
        if response.status == 202 and not data and "id" not in message:
            return None
        if response.headers.get_content_type() != "application/json":
            raise ClientError("client_response", "Expected a JSON MCP response.")
        value = decode_json(data, source="response")
        ident = message.get("id")
        if (not isinstance(value, dict) or value.get("jsonrpc") != "2.0" or "id" not in value
                or type(value["id"]) is not type(ident) or value["id"] != ident
                or ("result" in value) == ("error" in value)
                or ("result" in value and response.status != 200)):
            raise ClientError("client_response", "The MCP response did not match the request.")
        if self.token and self.token in json.dumps(value, ensure_ascii=False):
            raise ClientError("client_response", "The MCP response contained a protected credential.")
        return value

    def _normalize_response(self, response, data, capabilities):
        if response.headers.get_content_type() != "application/json":
            raise ClientError("client_response", "The operator or an intermediary returned a non-JSON response.")
        value = decode_json(data, source="response")
        if capabilities and response.status == 200:
            check_capabilities(value)
            return {"ok": True, "value": value}
        if not isinstance(value, dict) or type(value.get("ok")) is not bool:
            raise ClientError("client_response", "The response is not a Cayapa result envelope.")
        if value["ok"]:
            if response.status != 200 or "value" not in value or not isinstance(value.get("requestId"), str):
                raise ClientError("client_response", "The successful response has an invalid status or missing fields.")
        else:
            error = value.get("error")
            if response.status < 400 or not isinstance(error, dict) or not isinstance(error.get("code"), str) or not isinstance(error.get("message"), str):
                raise ClientError("client_response", "The error response has an invalid status or missing fields.")
            if "retryable" in error and type(error["retryable"]) is not bool:
                raise ClientError("client_response", "The error response has an invalid retryable field.")
            if self.token:
                error["message"] = error["message"].replace(self.token, "[redacted]")
        return value
