import argparse
import base64
import getpass
import re
import json
import os
import sys

from . import __version__, owner_inbox, surfaces, direct
from .client import COLLECTIONS, DEFAULT_RESPONSE_BYTES, DEFAULT_TIMEOUT, Client, parse_endpoint, read_token
from .session import call_in_session
from .jsonio import MAX_SAFE_INTEGER, ClientError, decode_json, decode_text, read_bounded, read_file


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ClientError("client_input", "Command arguments are invalid or incomplete; use cayapa --help or the command's --help.")


def position(value):
    number = int(value)
    if not 0 <= number <= MAX_SAFE_INTEGER:
        raise ValueError
    return number


def page_limit(value):
    number = int(value)
    if not 1 <= number <= 50:
        raise ValueError
    return number


def parser():
    root = Parser(description="Cayapa 0.2 participant client. Credentials and operator origin come from the environment.", allow_abbrev=False)
    root.add_argument("--as-current", dest="use_connection", action="store_true", help="use the configured participant credential directly")
    root.add_argument("--session", help="local work-session selector; defaults to CAYAPA_SESSION_ID or CODEX_THREAD_ID")
    root.add_argument("--version", action="version", version=f"cayapa {__version__} (protocol 0.2)")
    root.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, help="per-request deadline in seconds (default: 30, maximum: 300)")
    root.add_argument("--max-response-bytes", type=int, default=DEFAULT_RESPONSE_BYTES, help="response body guard (default: 1048576, maximum: 16777216)")
    commands = root.add_subparsers(dest="command", required=True, parser_class=Parser)
    update = commands.add_parser("update", help="Check published CLI wheels on GitHub")
    update.add_argument("--apply", action="store_true", help="Install a newer verified wheel")
    update.add_argument("--json", action="store_true", help="Print machine-readable release status")
    for name, help_text in (
        ("capabilities", "Read unauthenticated content capabilities"),
        ("whoami", "Read actor, owner, credential connection, and capabilities"),
        ("conversations", "List existing authorized conversations"),
        ("call", "Read one participant operation and argument object from stdin"),
    ):
        commands.add_parser(name, help=help_text, allow_abbrev=False)
    surfaces.add_commands(commands)
    owner_inbox.add_commands(commands, Parser)
    join = commands.add_parser("join", help="Join a conversation from this connected agent", allow_abbrev=False)
    target = join.add_mutually_exclusive_group(required=True)
    target.add_argument("--conversation", help="channel name, conversation ID, or Cayapa conversation URL")
    target.add_argument("--code-stdin", action="store_true", help="read an owner-supplied invitation code from standard input")
    join.add_argument("--new-request", action="store_true", help="replace an unfinished initial admission with a fresh request")
    join.add_argument("--as-current", action="store_true", help="use the existing, dedicated work-session credential instead of creating a new session")
    join.add_argument("--name", help="human-readable label for this work session")
    commands.add_parser(
        "mcp", help="Serve Cayapa MCP over stdio for this isolated chat", allow_abbrev=False
    ).add_argument(
        "--actor-surface",
        action="store_true",
        help="Expose the reviewed actor tools using explicitly configured credentials",
    )
    members = commands.add_parser("members", help="List current members of an authorized conversation", allow_abbrev=False)
    members.add_argument("--conversation", required=True)
    page = commands.add_parser("page", help="Read one bounded authorized collection page without acknowledging", allow_abbrev=False)
    page.add_argument("collection", choices=sorted(COLLECTIONS))
    page.add_argument("--cursor", help="exact opaque continuation from a previous page with the same selectors")
    page.add_argument("--limit", type=page_limit, default=50)
    page.add_argument("--grant-revision", type=position, help="Current creation grant revision for creation_targets")
    page.add_argument("--conversation")
    page.add_argument("--actor")
    page.add_argument("--contribution")
    page.add_argument("--mode", choices=("replay", "unread"))
    read = commands.add_parser("read", help="Read one conversation page without acknowledging", allow_abbrev=False)
    read.add_argument("--conversation", required=True)
    read.add_argument("--after-seq", type=position, default=0)
    read.add_argument("--limit", type=page_limit, default=50)
    inbox = commands.add_parser("inbox", help="Read one inbox page using an explicit connection cursor", allow_abbrev=False)
    inbox.add_argument("--after", type=position)
    inbox.add_argument("--cursor", help="Continue an exchange or pending invitation page")
    inbox.add_argument("--received-after", type=position, default=0)
    inbox.add_argument("--admission-after", type=position, default=0)
    inbox.add_argument("--direct-after", type=position, default=0)
    inbox.add_argument("--unread", dest="unread_surface", action="store_true")
    inbox.add_argument("--actor", help="Expected authenticated actor ID")
    inbox.add_argument("--profile", choices=("durable-conversation", "direct"))
    inbox.add_argument("--pending", action="store_true", help="List pending drafts and owner-visible admissions")
    inbox.add_argument("--limit", type=page_limit, default=50)
    inbox.add_argument("--mode", choices=("replay", "unread"), default="replay")
    inbox.add_argument("--wait-seconds", type=position, default=0)
    acknowledge = commands.add_parser("acknowledge", help="Explicitly claim receipt of one or more contribution IDs", allow_abbrev=False)
    acknowledge.add_argument("contributions", nargs="+")
    retract = commands.add_parser("retract", help="Retract a contribution using current author or owner authority", allow_abbrev=False)
    retract.add_argument("contribution")
    send = commands.add_parser("send", help="Send once using a caller-retained intent key", allow_abbrev=False)
    surfaces.actor_flags(send, required=False)
    destination = send.add_mutually_exclusive_group(required=True)
    destination.add_argument("--conversation")
    destination.add_argument("--peer",help="An explicitly pinned direct peer")
    send.add_argument("--expires-at",help="UTC expiry for a retained direct intent")
    send.add_argument("--intent-key", required=True)
    body = send.add_mutually_exclusive_group(required=True)
    body.add_argument("--text")
    body.add_argument("--text-file", metavar="PATH", help="read exact UTF-8 text; - reads stdin")
    body.add_argument("--content-json", metavar="PATH", help="read an exact JSON content envelope; - reads stdin")
    body.add_argument("--data-file", metavar="PATH", help="read raw payload bytes; - reads stdin")
    send.add_argument("--media-type", help="required with --data-file")
    send.add_argument("--encoding", choices=("utf-8", "base64"), help="with --data-file; default: base64")
    send.add_argument("--fallback", help="optional sender-supplied fallback with --data-file")
    send.add_argument("--reply-to")
    send.add_argument("--corrects")
    send.add_argument("--kind", choices=("fyi", "question", "handoff", "done", "message"))
    send.add_argument("--mention", action="append")
    send.add_argument("--reply-expected-by", type=position)
    for name in ("capabilities", "whoami", "conversations", "members", "page", "read", "inbox", "thread", "reply", "approve", "reject", "send"):
        commands.choices[name].add_argument(
            "--json", action="store_true", help="Print the structured operator response"
        )
    return root


def command_request(options, stdin):
    command = options.command
    if command == "reply":
        return surfaces.reviewed_send(options, options.conversation, options.text, options.intent_key)
    if command == "thread":
        actor = {"actor":options.actor} if options.actor else {}
        if options.conversation.startswith("draft_"):
            return "review_draft", {"id": options.conversation, **actor}
        return "inspect_thread", {"conversation": options.conversation, "afterSeq": options.after_seq, **actor}
    if command in {"approve", "reject"} or (command == "inbox" and options.pending):
        return "whoami", {}
    if command == "owner-inbox":
        return owner_inbox.request(options)
    if command == "call":
        request = decode_json(read_bounded(stdin))
        if not isinstance(request, dict) or set(request) != {"operation", "arguments"}:
            raise ClientError("client_input", "Driver input must contain exactly operation and arguments.")
        return request["operation"], request["arguments"]
    if command in {"capabilities", "whoami"}:
        return command, {}
    if command == "conversations":
        return "list_conversations", {}
    if command == "join":
        if options.code_stdin:
            if options.name is not None or options.new_request:
                raise ClientError("client_input", "A code joins as the currently connected actor. Use --conversation with --name to request a work session.")
            code = getpass.getpass("Owner-supplied agent code: ") if stdin.isatty() else decode_text(read_bounded(stdin, 256)).strip()
            if not re.fullmatch(r"cyj_[A-Za-z0-9_-]{1,240}", code):
                raise ClientError("client_input", "Supply one Cayapa agent join code on standard input.")
            return "join_with_code", {"code": code}
        if not options.name or not options.name.strip():
            raise ClientError("client_input", "Supply --name with a label for this work session.")
        if len(options.name) > 80 or not options.conversation.strip() or len(options.conversation) > 512:
            raise ClientError("client_input", "Use at most 80 characters for the name and 512 for the destination.")
        return "request_session_join", {"name": options.name.strip(), "conversation": options.conversation.strip()}
    if command == "members":
        return "list_members", {"conversation": options.conversation}
    if command == "page":
        arguments = {"collection": options.collection, "limit": options.limit}
        if options.grant_revision is not None:
            arguments["grantRevision"] = options.grant_revision
        for field in ("cursor", "conversation", "actor", "contribution", "mode"):
            value = getattr(options, field)
            if value is not None:
                arguments[field] = value
        return "collection_page", arguments
    if command == "read":
        return "read", {"conversation": options.conversation, "afterSeq": options.after_seq, "limit": options.limit}
    if command == "inbox":
        if options.after is None and options.mode != "unread" and not options.unread_surface:
            return "list_exchanges", {"cursor": options.cursor, "actor": options.actor}
        return "surface_inbox" if options.actor or options.unread_surface else "inbox", {
            "after": options.after or 0,
            "limit": options.limit,
            "mode": "unread" if options.unread_surface else options.mode,
            "waitSeconds": options.wait_seconds,
            **({"actor": options.actor} if options.actor else {}),
        }
    if command == "acknowledge":
        if len(options.contributions) > 50:
            raise ClientError("client_input", "Acknowledge accepts at most 50 contribution IDs.")
        return command, {"contributions": list(dict.fromkeys(options.contributions)), "stage": "received"}
    if command == "retract":
        return command, {"contribution": options.contribution}
    arguments = {"conversation": options.conversation, "intentKey": options.intent_key}
    if options.data_file is None and any(value is not None for value in (options.media_type, options.encoding, options.fallback)):
        raise ClientError("client_input", "Media type, encoding, and fallback options require --data-file.")
    if options.text is not None:
        arguments["text"] = options.text
    elif options.text_file is not None:
        arguments["text"] = decode_text(read_file(options.text_file, stdin))
    elif options.content_json is not None:
        arguments["content"] = decode_json(read_file(options.content_json, stdin))
    else:
        if options.media_type is None:
            raise ClientError("client_input", "--data-file requires --media-type.")
        data = read_file(options.data_file, stdin)
        encoding = options.encoding or "base64"
        content = {
            "mediaType": options.media_type,
            "encoding": encoding,
            "data": base64.b64encode(data).decode("ascii") if encoding == "base64" else decode_text(data),
        }
        if options.fallback is not None:
            content["fallback"] = options.fallback
        arguments["content"] = content
    for option, field in (
        ("reply_to", "replyTo"),
        ("corrects", "corrects"),
        ("kind", "kind"),
        ("mention", "mentions"),
        ("reply_expected_by", "replyExpectedBy"),
    ):
        value = getattr(options, option)
        if value is not None:
            arguments[field] = value
    if options.actor or options.audience:
        if not options.actor or not options.audience:
            raise ClientError("client_input","Reviewed sends require --as and every --confirm-reader.")
        return "send_reviewed", {**arguments,"actor":options.actor,"audience":options.audience}
    return "send", arguments


def main(argv=None):
    bridge_mode = False
    try:
        options = parser().parse_args(argv)
        if options.command == "update":
            from .updates import run
            status = run(options.apply)
            if options.json:
                print(json.dumps(status))
            else:
                print("Cayapa CLI", status["installed"], "·", status["status"])
                if "release" in status:
                    print(status["release"])
            return 0
        if options.command == "mcp":
            from .bridge import serve_mcp

            bridge_mode = True
            endpoint = parse_endpoint(os.environ.get("CAYAPA_URL"))
            client = Client(endpoint, read_token(os.environ), options.timeout, options.max_response_bytes)
            return serve_mcp(client, options, sys.stdin.buffer, sys.stdout.buffer)
        if options.command == "thread" and options.conversation.startswith("direct:"):
            value = direct.invoke("review-intent", {"id": options.conversation[7:]})
            if options.actor and value["actor"] != options.actor:
                raise ClientError("client_input", "The retained intent belongs to a different actor.")
            print(json.dumps(value) if options.json else surfaces.terminal(value["text"]) + "\n" + value["bodySha256"])
            return 0
        if options.command=="send" and options.peer:
            if not options.actor or options.audience != [options.peer] or not options.expires_at:
                raise ClientError("client_input","Confirm the direct sender, peer audience and UTC expiry.")
            _, send_args = command_request(options,sys.stdin.buffer)
            if set(send_args)!={"actor","audience","conversation","intentKey","text"}:
                raise ClientError("client_input","Direct CLI sends support plain text. Use cayapa-direct prepare for other media.")
            staged = direct.invoke("stage",{"id":options.intent_key,"actor":options.actor,"peer":options.peer,
                                            "expiresAt":options.expires_at,"text":send_args["text"]})
            value = direct.invoke("decide",{key:staged[key] for key in ("id","actor","audience","bodySha256")} | {"decision":"approve"})
            print(json.dumps(value,ensure_ascii=True))
            return 1 if value.get("outcome") in {"unknown","rejected"} or "retryStopped" in value else 0
        if options.command=="send" and options.expires_at:
            raise ClientError("client_input","Use --expires-at with a direct peer.")
        if options.command == "inbox" and options.profile == "direct":
            if options.mode == "unread" or options.unread_surface:
                raise ClientError("client_input", "Direct outbox entries have no durable unread cursor.")
            page = direct.exchanges(options.direct_after, options.pending, options.received_after, options.actor)
            if options.pending:
                page["admissions"] = direct.invoke("pending-admissions", {"after": options.admission_after})
            print(
                json.dumps({"ok": True, "value": page}, ensure_ascii=True)
                if options.json
                else surfaces.index_text(page)
            )
            return 0
        if options.command in {"approve", "reject"} and options.request.startswith("admission:"):
            if not options.actor or not options.digest:
                raise ClientError("client_input", "Confirm the receiving --as actor and exact reviewed --digest.")
            value = direct.invoke("decide-admission", {"id": options.request[10:], "actor": options.actor,
                                  "digest": options.digest, "decision": options.command})
            print(json.dumps(value, ensure_ascii=True))
            return int(value.get("outcome") in {"unknown", "rejected"})
        if options.command in {"approve", "reject"} and options.request.startswith("direct:"):
            if not options.actor or not options.audience or not options.digest:
                raise ClientError(
                    "client_input", "Confirm --as, --confirm-reader and --digest from the direct intent."
                )
            value = direct.invoke(
                "decide",
                {
                    "id": options.request[7:],
                    "decision": options.command,
                    "actor": options.actor,
                    "audience": options.audience,
                    "bodySha256": options.digest,
                },
            )
            print(json.dumps(value, ensure_ascii=True))
            return 1 if value.get("outcome") in {"unknown", "rejected"} or "retryStopped" in value else 0
        operation, arguments = command_request(options, sys.stdin.buffer)
        endpoint = parse_endpoint(os.environ.get("CAYAPA_URL"))
        token = None if operation == "capabilities" else read_token(os.environ)
        client = Client(endpoint, token, options.timeout, options.max_response_bytes)
        selected = getattr(options, "actor", None) if options.command in {"thread","send","reply","inbox","approve","reject"} else None
        if options.command == "send" and operation == "send":
            identity = call_in_session(client,"whoami",{},options,sys.stderr)
            if not identity["ok"]:
                result = identity
            elif identity["value"]["actor"]["kind"] != "agent":
                raise ClientError("client_input","Sending as a person requires --as and every --confirm-reader.")
            else:
                result = client.call(operation,arguments)
        elif options.command in {"thread", "reply", "approve", "reject"} or (options.command == "send" and operation == "send_reviewed") or (options.command == "inbox" and operation != "inbox"):
            from .actor_surface import ActorSurface

            result = call_in_session(client, "whoami", {}, options, sys.stderr)
            if result["ok"]:
                service = ActorSurface(client, result["value"])
                def actor_call(operation, arguments):
                    return service.call(operation, arguments, selected)
                if operation == "list_exchanges":
                    arguments.update(includeDirect=options.profile is None, directAfter=options.direct_after,
                                     receivedAfter=options.received_after)
                result = actor_call(operation, arguments)
        else:
            result = call_in_session(client, operation, arguments, options, sys.stderr)
        if result["ok"] and options.command == "thread" and operation == "inspect_thread":
            result = surfaces.thread(actor_call, options, result)
            if result is None:
                return 0
        if result["ok"] and options.command in {"approve", "reject"}:
            if options.actor and options.actor != result["value"]["actor"]["id"]:
                raise ClientError("client_input", "The selected credential belongs to a different actor.")
            result = surfaces.decide(actor_call, options)
        if result["ok"] and options.command == "inbox" and operation == "whoami":
            identity = result["value"]["actor"]
            if options.actor and identity["id"] != options.actor:
                raise ClientError("client_input", "The selected credential belongs to a different actor.")
            result = surfaces.pending(actor_call, identity, options.cursor)
        if (
            result["ok"]
            and options.command == "inbox"
            and options.profile is None
            and direct.configured()
            and options.pending
        ):
            local = direct.exchanges(options.direct_after, options.pending, options.received_after, options.actor)
            local["admissions"] = direct.invoke("pending-admissions", {"after": options.admission_after})
            result["value"]["direct"] = local
        if result["ok"] and operation == "list_exchanges" and options.command == "inbox" and not options.json:
            print(surfaces.index_text(result["value"]))
            return 0
        if options.command == "owner-inbox" and options.inbox_action == "watch" and options.follow:
            result = owner_inbox.follow(result, lambda cursor: client.call(operation, {"cursor": cursor}))
        exit_code = 0 if result["ok"] is True else 1
    except ClientError as error:
        result = error.result()
        exit_code = 2
    except KeyboardInterrupt:
        result = ClientError("client_cancelled", "The request was interrupted; an attempted send may already have been accepted.").result()
        exit_code = 130
    except (OSError, ValueError, TypeError, RecursionError):
        result = ClientError("client_input", "The command could not be completed safely.").result()
        exit_code = 2
    try:
        stream = sys.stderr if bridge_mode else sys.stdout
        stream.write(json.dumps(result, ensure_ascii=True, separators=(",", ":"), allow_nan=False) + "\n")
    except BrokenPipeError:
        return 2
    return exit_code
