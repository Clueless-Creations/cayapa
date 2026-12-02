import json
import os
import subprocess

from .jsonio import ClientError, decode_json


def configured():
    return bool(os.environ.get("CAYAPA_DIRECT_HOME"))


def invoke(command, arguments):
    home = os.environ.get("CAYAPA_DIRECT_HOME")
    if not home or not os.path.isabs(home):
        raise ClientError("client_configuration", "Configure CAYAPA_DIRECT_HOME for this host session.")
    cmd = ["cayapa-direct", command, "--home", home]
    if command == "decide-admission":
        config = os.environ.get("CAYAPA_DIRECT_OWNER_CONFIG")
        if not config or not os.path.isabs(config):
            raise ClientError("client_configuration", "Set CAYAPA_DIRECT_OWNER_CONFIG to review a direct admission.")
        cmd.extend(["--owner-config", config])
    try:
        process = subprocess.run(
            cmd,
            input=json.dumps(arguments).encode(),
            capture_output=True,
            env={k:os.environ[k] for k in ("PATH","LANG","LC_ALL","TMPDIR","SSL_CERT_FILE","SSL_CERT_DIR") if k in os.environ},
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        raise ClientError(
            "direct_unavailable",
            "The local direct host did not return a result. Inspect the retained intent for its current outcome.",
        ) from None
    result = decode_json(process.stdout)
    if not isinstance(result, dict) or (
        process.returncode and not (command in {"decide", "decide-admission"} and result.get("outcome") in {"unknown", "rejected"})
    ):
        raise ClientError("direct_unavailable", "The direct host could not complete the operation.")
    return result


def exchanges(after=0, pending=False, received_after=0, actor=None):
    page = invoke("exchanges", {"after": after, "pending": pending, "receivedAfter": received_after})
    if not isinstance(page, dict) or not isinstance(page.get("items"), list):
        raise ClientError("client_response", "Invalid direct exchange index.")
    fields = (
        "id",
        "profile",
        "actor",
        "owner",
        "audience",
        "peerAddress",
        "attempts",
        "expiresAt",
        "outcome",
        "bodySha256",
        "review",
    )
    incoming_fields = (
        "id",
        "profile",
        "actor",
        "owner",
        "peerAddress",
        "operator",
        "audience",
        "bodySha256",
        "expiresAt",
        "delivery",
    )
    try:
        items = [
            {key: item[key] for key in fields} for item in page["items"] if actor is None or item["actor"] == actor
        ]
        received = page["received"]
        incoming = [
            {key: item[key] for key in incoming_fields}
            for item in received["items"]
            if actor is None or actor in item["audience"]
        ]
        return {"items": items, "next": page["next"], "received": {"items": incoming, "next": received["next"]}}
    except (KeyError, TypeError):
        raise ClientError("client_response", "Invalid direct exchange metadata.") from None
