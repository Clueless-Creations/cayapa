import json
import math
from pathlib import Path


MAX_INPUT_BYTES = 131072
MAX_REQUEST_BYTES = 65536
MAX_SAFE_INTEGER = 9007199254740991


class ClientError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message

    def result(self):
        return {
            "ok": False,
            "error": {
                "code": self.code,
                "message": self.message,
                "retryable": False,
            },
            "source": "client",
        }


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate JSON member")
        value[key] = item
    return value


def finite_number(value):
    result = float(value)
    if not math.isfinite(result):
        raise ValueError("nonfinite JSON number")
    return result


def reject_constant(value):
    raise ValueError("nonstandard JSON number")


def decode_json(data, source="input"):
    try:
        return json.loads(
            data.decode("utf-8"),
            object_pairs_hook=unique_object,
            parse_float=finite_number,
            parse_constant=reject_constant,
        )
    except (UnicodeError, ValueError, RecursionError):
        raise ClientError(
            "client_input" if source == "input" else "client_response",
            "JSON must be valid UTF-8 with unique object members and finite numbers.",
        ) from None


def encode_request(value):
    try:
        encoded = json.dumps(
            value, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode("utf-8", errors="backslashreplace")
    except (TypeError, ValueError, RecursionError):
        raise ClientError("client_input", "Arguments cannot be encoded as JSON.") from None
    if len(encoded) > MAX_REQUEST_BYTES:
        raise ClientError("client_input", "The encoded request exceeds 65536 bytes.")
    return encoded


def read_bounded(stream, limit=MAX_INPUT_BYTES):
    try:
        value = stream.read(limit + 1)
    except OSError:
        raise ClientError("client_input", "The input could not be read.") from None
    if len(value) > limit:
        raise ClientError("client_input", "The input exceeds the configured byte limit.")
    return value


def read_file(path, stdin, limit=MAX_INPUT_BYTES):
    if path == "-":
        return read_bounded(stdin, limit)
    try:
        with Path(path).open("rb") as stream:
            return read_bounded(stream, limit)
    except OSError:
        raise ClientError("client_input", "The input file could not be read.") from None


def decode_text(data):
    try:
        return data.decode("utf-8")
    except UnicodeError:
        raise ClientError("client_input", "The text file is not valid UTF-8.") from None
