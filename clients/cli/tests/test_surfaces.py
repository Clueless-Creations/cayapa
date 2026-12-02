import unittest

from cayapa_cli.main import command_request, parser
from cayapa_cli.surfaces import thread_text
from cayapa_cli.jsonio import ClientError


class ActorSurfaceTests(unittest.TestCase):
    def test_reviewed_reply_binds_actor_and_complete_audience(self):
        options = parser().parse_args(
            [
                "reply",
                "room",
                "--as",
                "agent",
                "--text",
                "Hello",
                "--intent-key",
                "one",
                "--confirm-reader",
                "person",
                "--confirm-reader",
                "agent",
            ]
        )
        operation, args = command_request(options, None)
        self.assertEqual(operation, "send_reviewed")
        self.assertEqual(args["audience"], ["person", "agent"])
        self.assertEqual(args["actor"], "agent")
        options.audience = []
        with self.assertRaises(ClientError):
            command_request(options, None)

    def test_thread_reports_tombstones_and_observed_receipts(self):
        row = {
            "convSeq": 1,
            "author": {"name": "Assistant"},
            "owner": {"name": "Morgan"},
            "text": "discarded",
            "removed": {"by": "owner"},
            "receivedBy": [],
        }
        thread = {
            "conversation": "room",
            "actor": "person",
            "items": [row],
            "omitted": None,
            "audience": {"members": [], "omitted": None},
        }
        text = thread_text(thread)
        self.assertIn("Assistant · owner Morgan", text)
        self.assertIn("Removed by owner", text)
        self.assertIn("no receipt observed", text)
        self.assertNotIn("discarded", text)
        row["receivedBy"].append({"actor": {"name": "Alex"}})
        self.assertIn("Receipt recorded: Alex", thread_text(thread))
