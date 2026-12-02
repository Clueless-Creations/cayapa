import io
import unittest
from unittest.mock import patch

from cayapa_cli.main import command_request, parser
from cayapa_cli.owner_inbox import follow


class OwnerInboxTests(unittest.TestCase):
    def test_addressing_and_claim_revision_survive_argument_mapping(self):
        def request(*args):
            return command_request(parser().parse_args(["owner-inbox", *args]), io.BytesIO())

        common = ["invite", "--conversation", "room", "--owner", "leo", "--summary", "review", "--intent-key", "same"]
        operation, delegated = request(*common)
        self.assertEqual(operation, "owner_inbox_invite")
        self.assertEqual(delegated, {"owner": "leo", "conversation": "room", "summary": "review", "intentKey": "same"})
        self.assertEqual(request(*common, "--target", "river")[1], {**delegated, "target": "river"})
        self.assertEqual(request("claim", "--id", "work", "--revision", "2", "--intent-key", "take"),
                         ("owner_inbox_claim", {"id": "work", "revision": 2, "intentKey": "take"}))
        self.assertEqual(request("watch", "--cursor", "resume"), ("owner_inbox_poll", {"cursor": "resume"}))

    def test_watch_uses_operator_delay_and_resumes_only_its_own_cursor(self):
        polls = []
        def poll(cursor):
            polls.append(cursor)
            return {"ok": False, "error": {"code": "unauthorized"}}

        with patch("time.sleep") as sleep, patch("sys.stdout", new_callable=io.StringIO):
            error = follow({"ok": True, "value": {"cursor": "next", "nextPollMs": 15000}}, poll)
        sleep.assert_called_once_with(15)
        self.assertEqual(polls, ["next"])
        self.assertEqual(error["error"]["code"], "unauthorized")
