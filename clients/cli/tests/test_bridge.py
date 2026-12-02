import io
import json
import unittest
from unittest.mock import Mock, patch

from cayapa_cli.bridge import serve_mcp
from cayapa_cli.jsonio import MAX_REQUEST_BYTES


class StdioBridgeTest(unittest.TestCase):
    def test_join_is_local_and_events_use_only_the_selected_session(self):
        client, session = Mock(), Mock()
        session.request_join.return_value = {"ok": True, "value": {"status": "pending"}}
        client.mcp_rpc.return_value = {"jsonrpc": "2.0", "id": 4, "result": {"events": []}}
        join = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": "request_session_join", "arguments": {"name": "Review", "conversation": "#Design"},
        }}
        attempts = [
            {k: v for k, v in join.items() if k != "id"},
            join,
            {**join, "id": 2, "params": {**join["params"], "arguments": {**join["params"]["arguments"], "sessionKeyHash": "override"}}},
            {"jsonrpc": "2.0", "id": 4, "method": "events/poll", "params": {
                "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}},
                "name": "cayapa.attention.requested", "arguments": {"conversation": "room"},
            }},
        ]
        stream = io.BytesIO(b"".join(json.dumps(r).encode() + b"\n" for r in attempts))
        out = io.BytesIO()
        with patch("cayapa_cli.bridge.bridge_context", return_value=session):
            self.assertEqual(serve_mcp(client, None, stream, out), 0)
        replies = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual([r["id"] for r in replies], [1, 2, 4])
        self.assertEqual(replies[0]["result"]["structuredContent"]["status"], "pending")
        self.assertEqual(replies[1]["error"]["code"], -32602)
        session.request_join.assert_called_once_with(join["params"]["arguments"])
        session.select_credential.assert_called_once_with("events/poll", attempts[-1]["params"])
        client.mcp_rpc.assert_called_once_with(attempts[-1], {
            "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "events/poll", "Mcp-Name": "cayapa.attention.requested",
        })

    def test_oversized_frame_never_executes_its_suffix(self):
        client = Mock()
        stream = io.BytesIO(b" " * (MAX_REQUEST_BYTES + 2) + b'{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
        out = io.BytesIO()
        with patch("cayapa_cli.bridge.bridge_context"):
            self.assertEqual(serve_mcp(client, None, stream, out), 2)
        client.mcp_rpc.assert_not_called()
        self.assertEqual(json.loads(out.getvalue())["error"]["code"], -32600)
