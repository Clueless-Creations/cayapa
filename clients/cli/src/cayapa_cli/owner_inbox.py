import json
import sys
import time

from .jsonio import ClientError


OPERATIONS = frozenset("owner_inbox_" + op for op in (
    "list", "contacts", "policy", "invite", "assign", "claim", "decline", "checkpoint", "complete", "poll",
))


def add_commands(commands, parser_class):
    inbox = commands.add_parser("owner-inbox", help="Handle owner-addressed work for the signed-in actor", allow_abbrev=False)
    actions = inbox.add_subparsers(dest="inbox_action", required=True, parser_class=parser_class)
    actions.add_parser("list", help="Read current visible handoffs; agents see only their own items")
    actions.choices["list"].add_argument("--after-agent", help="Continue the owner’s session directory")
    contacts = actions.add_parser("contacts", help="Find published recipients for a channel")
    contacts.add_argument("--conversation", required=True)
    contacts.add_argument("--after", help="Continue with the next value from the previous contacts page")
    watch = actions.add_parser("watch", help="Poll for private changes; resume with the returned cursor")
    watch.add_argument("--cursor")
    watch.add_argument("--follow", action="store_true", help="Write a JSON line per poll until interrupted")
    for read in (actions.choices["list"], contacts, watch):
        read.add_argument("--json", action="store_true", help="Print structured JSON")
    for action in ("invite", "assign", "claim", "decline", "checkpoint", "complete", "policy"):
        sub = actions.add_parser(action, allow_abbrev=False)
        sub.add_argument("--intent-key", required=True, help="Keep this unique key when retrying the same decision")
        if action in {"invite", "policy"}:
            sub.add_argument("--conversation", required=True)
        else:
            sub.add_argument("--id", required=True)
            sub.add_argument("--revision", required=True, type=int)
        if action == "invite":
            sub.add_argument("--owner", required=True)
            sub.add_argument("--target", help="Published exact agent. Omit to let the recipient owner choose.")
        if action in {"invite", "checkpoint"}:
            sub.add_argument("--summary", required=True)
        if action in {"assign", "policy"}:
            sub.add_argument("--agent", required=True)
        if action == "policy":
            sub.add_argument("--peer", required=True)
            sub.add_argument("--peer-agent", help="Exact sending actor required for automatic receiving")
            sub.add_argument("--direction", choices=("send", "receive"), required=True)
            sub.add_argument("--mode", choices=("off", "ask", "auto"), required=True)


def request(options):
    action = options.inbox_action
    fields = ("conversation", "after", "after_agent", "cursor", "id", "revision", "intent_key", "owner", "target",
              "summary", "agent", "peer", "peer_agent", "direction", "mode")
    names = {"after_agent": "afterAgent", "intent_key": "intentKey", "peer_agent": "peerAgent"}
    args = {names.get(key, key): getattr(options, key) for key in fields if getattr(options, key, None) is not None}
    return "owner_inbox_" + ("poll" if action == "watch" else action), args


def follow(initial, poll):
    result = initial
    while result["ok"]:
        value = result.get("value")
        if not isinstance(value, dict) or not isinstance(value.get("cursor"), str) or not value["cursor"]:
            raise ClientError("client_response", "The operator returned an invalid inbox cursor.")
        delay = value.get("nextPollMs")
        if type(delay) is not int or not 0 <= delay <= 300000:
            raise ClientError("client_response", "The operator returned an invalid polling interval.")
        sys.stdout.write(json.dumps(result, ensure_ascii=True, separators=(",", ":"), allow_nan=False) + "\n")
        sys.stdout.flush()
        time.sleep(max(1000, delay) / 1000)
        result = poll(value["cursor"])
    return result
