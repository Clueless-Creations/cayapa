"""MCP stdio for a host that supplies one stable selector per conversation."""

import base64
import json
import re

from .jsonio import ClientError, MAX_REQUEST_BYTES, decode_json
from .session import bridge_context
from . import direct

VERSION = "2026-07-28"
VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
NAMED_METHODS = {
    "tools/call", "prompts/get", "resources/read", "events/poll", "events/stream",
    "events/subscribe", "events/unsubscribe",
}
JOIN = "request_session_join"
JOIN_TOOL = {
    "name": JOIN,
    "description": "Request to join your owner's intended Cayapa conversation from this chat. Choose a human-readable name and the destination. If approval is pending, show the review link and repeat this call after approval. The host keeps and reuses this chat's private identity.",
    "inputSchema": {"type": "object", "properties": {
        "name": {"type": "string", "minLength": 1, "maxLength": 80},
        "conversation": {"type": "string", "minLength": 1, "maxLength": 512},
        "newRequest": {"type": "boolean", "description": "Start a replacement request only when the owner asks to replace a previous pending or declined request. Leave absent for ordinary retries."},
    }, "required": ["name", "conversation"], "additionalProperties": False},
}
SESSION_INSTRUCTIONS = "This connector is bound to this host chat. Use request_session_join with the owner's intended conversation and a human-readable name before participating. Other tools run as the joined work session."


def rpc_error(request_id, code, message, data=None):
    error = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": request_id, "error": error}


def name_header(text):
    if not text or text.strip() != text or not text.isascii() or not text.isprintable() or (
        text.startswith("=?base64?") and text.endswith("?=")
    ):
        return "=?base64?" + base64.b64encode(text.encode("utf-8")).decode("ascii") + "?="
    return text


def tool_result(request_id, envelope, modern):
    value = envelope["value"] if envelope["ok"] else {"error": envelope["error"]}
    result = {"content": [{"type": "text", "text": json.dumps(value, ensure_ascii=True)}],
              "structuredContent": value, "isError": not envelope["ok"]}
    if modern:
        result["resultType"] = "complete"
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def dispatch(client, session, message):
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return rpc_error(None, -32600, "Invalid JSON-RPC request")
    method = message.get("method")
    request_id = message.get("id")
    if not isinstance(method, str) or not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_./-]{0,127}", method):
        return rpc_error(None, -32600, "Invalid MCP method")
    if "id" not in message:
        return None
    if type(request_id) not in {str, int}:
        return rpc_error(None, -32600, "Invalid request identifier")
    params = message.get("params", {})
    if not isinstance(params, dict) or not isinstance(params.get("_meta", {}), dict):
        return rpc_error(request_id, -32602, "Invalid request parameters")
    version = params.get("_meta", {}).get(VERSION_KEY)
    if version is not None and version != VERSION:
        return rpc_error(request_id, -32022, "Unsupported protocol version", {"requested": version, "supported": [VERSION]})
    modern = version == VERSION
    if modern and not isinstance(params["_meta"].get("io.modelcontextprotocol/clientCapabilities"), dict):
        return rpc_error(request_id, -32602, "Per-request clientCapabilities must be an object")
    if method == "tools/call" and params.get("name") == JOIN:
        arguments = params.get("arguments", {})
        if (not isinstance(arguments, dict) or not {"name", "conversation"}.issubset(arguments)
                or set(arguments) - {"name", "conversation", "newRequest"}
                or ("newRequest" in arguments and type(arguments["newRequest"]) is not bool)):
            return rpc_error(request_id, -32602, "Supply a name and a conversation")
        try:
            return tool_result(request_id, session.request_join(arguments), modern)
        except ClientError as error:
            return tool_result(request_id, error.result(), modern)

    try:
        session.select_credential(method, params)
        headers = {}
        if modern:
            headers = {"MCP-Protocol-Version": version, "Mcp-Method": method}
            if method in NAMED_METHODS:
                name = params.get("uri" if method == "resources/read" else "name")
                if not isinstance(name, str):
                    return rpc_error(request_id, -32602, "Missing MCP operation name")
                headers["Mcp-Name"] = name_header(name)
        response = client.mcp_rpc(message, headers)
    except ClientError as error:
        if method == "tools/call":
            return tool_result(request_id, error.result(), modern)
        return rpc_error(request_id, -32000, error.message)

    result = response.get("result") if isinstance(response, dict) else None
    if isinstance(result, dict):
        if (
            method == "tools/call"
            and params.get("name") == "list_exchanges"
            and direct.configured()
            and not result.get("isError")
        ):
            try:
                args = params.get("arguments", {})
                local = direct.exchanges(args.get("directAfter", 0),received_after=args.get("receivedAfter",0),actor=args.get("actor"))
                result["structuredContent"]["direct"] = local
                result["content"].append({"type": "text", "text": json.dumps(local, ensure_ascii=True)})
            except ClientError as error:
                result["structuredContent"]["directError"] = error.message
                result["content"].append({"type": "text", "text": error.message})
        if method == "tools/list":
            result["tools"] = [JOIN_TOOL if item.get("name") == JOIN else item for item in result.get("tools", [])]
        if method in {"initialize", "server/discover"}:
            result["instructions"] = SESSION_INSTRUCTIONS + " " + result.get("instructions", "")
    return response


def serve_mcp(client, options, stdin, stdout):
    from .actor_surface import ActorSurface

    surface = getattr(options, "actor_surface", False)
    if surface:
        try:
            from .apps import build_server
        except ModuleNotFoundError as error:
            if error.name != "mcp":
                raise
            raise ClientError("client_configuration", "Install cayapa-cli[apps] in this Python environment.") from None
        build_server(ActorSurface(client)).run()
        return 0
    session = bridge_context(client, options)
    while line := stdin.readline(MAX_REQUEST_BYTES + 2):
        too_large = len(line.rstrip(b"\n")) > MAX_REQUEST_BYTES
        if too_large:
            response = rpc_error(None, -32600, "MCP request exceeds the byte limit")
        else:
            try:
                message = decode_json(line)
                response = dispatch(client, session, message)
            except ClientError as error:
                response = rpc_error(
                    None, -32602 if surface else -32700, error.message if surface else "Invalid JSON message"
                )
        if response is not None:
            stdout.write(json.dumps(response, allow_nan=False, separators=(",", ":")).encode("utf-8") + b"\n")
            stdout.flush()
        if too_large:
            return 2
    return 0
