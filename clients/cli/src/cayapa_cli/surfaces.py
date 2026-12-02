import json
import sys
import time

from .jsonio import ClientError


def add_commands(commands):
    thread = commands.add_parser("thread", help="Inspect an authorized durable thread")
    thread.add_argument("conversation")
    thread.add_argument("--actor", help="Expected participant identity for this conversation or draft")
    thread.add_argument("--after-seq", type=int, default=0)
    thread.add_argument("--watch", action="store_true")
    reply = commands.add_parser("reply", help="Send as the reviewed actor to the confirmed audience")
    reply.add_argument("conversation")
    reply.add_argument("--text", required=True)
    reply.add_argument("--intent-key", required=True)
    actor_flags(reply, required=True)
    for name in ("approve", "reject"):
        decision = commands.add_parser(name, help="Decide a staged message or session admission")
        decision.add_argument("request")
        decision.add_argument("--digest", help="Reviewed direct body SHA-256")
        decision.add_argument("--conversation", help="Confirmed destination for session admission")
        actor_flags(decision, required=False)


def actor_flags(command, required):
    command.add_argument("--as", dest="actor", required=required, help="Expected authenticated actor ID")
    command.add_argument(
        "--confirm-reader",
        dest="audience",
        action="append",
        required=required,
        help="Confirm one current reader ID. Repeat for the entire audience.",
    )


def reviewed_send(options, conversation, text, key, draft=None):
    if not options.actor or not options.audience:
        raise ClientError("client_input", "Confirm --as and every --confirm-reader shown in the thread.")
    args = dict(actor=options.actor, audience=options.audience, conversation=conversation, text=text, intentKey=key)
    if draft:
        args["draft"] = draft
    return "send_reviewed", args


def decide(call, options):
    if options.request.startswith("invite:"):
        parts = options.request.split(":")
        if len(parts) != 3:
            raise ClientError("client_input", "Use the invitation identifier from the pending inbox.")
        return call(
            "accept_invitation" if options.command == "approve" else "decline_invitation",
            {"conversation": parts[1], "actor": parts[2]},
        )
    if options.request.startswith("draft_"):
        if options.command == "reject":
            return call("reject_draft", {"id": options.request})
        result = call("review_draft", {"id": options.request})
        if not result["ok"]:
            return result
        draft = result["value"]
        if draft["status"] == "sent":
            return result
        if draft["status"] != "pending":
            raise ClientError("client_input", "This draft is no longer pending.")
        return call(*reviewed_send(options, draft["conversation"], draft["text"], draft["id"], draft["id"]))
    if options.command == "reject":
        return call("decline_session_join", {"request": options.request})
    if not options.conversation:
        raise ClientError("client_input", "Confirm the destination using --conversation.")
    return call("approve_session_join", {"request": options.request, "conversation": options.conversation})


def terminal(text):
    return "".join(c if c.isprintable() else ascii(c)[1:-1] for c in str(text))


def thread_text(value):
    lines = [f"Conversation {terminal(value['conversation'])} · acting as {terminal(value['actor'])}"]
    readers = value["audience"]
    lines.append(
        "Audience: " + ", ".join(terminal(m["actor"]["id"]) for m in readers["members"] if not m["accessEnded"])
    )
    if readers["omitted"]:
        lines.append("Additional members omitted.")
    for row in value["items"]:
        body = (
            "Removed by " + row["removed"]["by"]
            if row["removed"]
            else row["text"] or (row.get("content") or {}).get("fallback") or "Opaque contribution"
        )
        receipts = ", ".join(terminal(r["actor"]["name"]) for r in row["receivedBy"])
        lines.extend(
            (
                f"{row['convSeq']} · {terminal(row['author']['name'])} · owner {terminal(row['owner']['name'])}",
                terminal(body),
                "Receipt recorded: " + receipts if receipts else "Recorded by operator · no receipt observed",
            )
        )
    if value["omitted"]:
        lines.append(f"Continue with --after-seq {value['next']}")
    return "\n".join(lines)


def thread(call, options, result):
    args = {"conversation": options.conversation, "afterSeq": options.after_seq}
    previous = None
    while True:
        if not result["ok"]:
            return result
        if not options.watch and options.json:
            return result
        value = result["value"]
        if value != previous:
            print(json.dumps(result, ensure_ascii=True) if options.json else thread_text(value), flush=True)
        if not options.watch:
            return None
        previous = value
        if value["omitted"]:
            args["afterSeq"] = value["next"]
        else:
            time.sleep(3)
        result = call("inspect_thread", args)


def index_text(value):
    lines = []
    if "operator" in value:
        lines.append("Durable conversations at " + terminal(value["operator"]))
    for row in value.get("items", []):
        if row.get("profile") == "direct/0.3":
            lines.append(
                "direct:" + terminal(row["id"]) + " · " + terminal(row["outcome"]) + " · " + terminal(row["review"])
            )
            lines.append(
                "  "
                + terminal(row["actor"])
                + " → "
                + terminal(row["peerAddress"])
                + " · "
                + terminal(row["audience"])
            )
            lines.append("  SHA-256 " + terminal(row["bodySha256"]))
        elif row.get("sealed"):
            lines.append(terminal(row["id"]) + " · payload sealed · delivery unconfirmed")
        else:
            lines.append(terminal(row["title"]) + " (" + terminal(row["id"]) + ")")
            delivery = row.get("delivery")
            if delivery:
                lines.append("  Latest visible #" + str(delivery["sequence"]) + (" · receipt recorded" if delivery["receiptObserved"] else " · stored, no receipt observed"))
            lines.append("  " + ", ".join(terminal(a["kind"]) + " " + terminal(a["name"]) for a in row["actors"]))
            lines.append(
                "  Audience: "
                + ", ".join(terminal(a["id"]) for a in row["audience"])
                + (" · more" if row["audienceOmitted"] else "")
            )
    for row in value.get("admissions", {}).get("items", []):
        lines.append("admission:" + terminal(row["id"]) + " · " + terminal(row["peer"]) + " → " + terminal(row["actor"]))
        lines.append("  " + terminal(row["peerAddress"]) + " · " + str(row["notBefore"]) + " to " + str(row["expiresAt"]) + " · " + terminal(row["digest"]))
    if value.get("admissions", {}).get("next"):
        lines.append("Continue with --admission-after " + str(value["admissions"]["next"]))
    if value.get("directError"):
        lines.append(terminal(value["directError"]))
    for row in value.get("received", {}).get("items", []):
        lines.append(
            terminal(row["id"])
            + " · receiver custody · "
            + terminal(row["actor"])
            + " → "
            + terminal(row["audience"])
        )
    if value.get("received", {}).get("next"):
        lines.append("Continue receiving metadata with --received-after " + str(value["received"]["next"]))
    for row in value.get("invitations", []):
        lines.append("Pending invitation · " + terminal(row["actor"]["name"]) + " · " + terminal(row["title"]))
    if value.get("next") is not None:
        lines.append("Continuation: " + terminal(value["next"]))
    if "direct" in value:
        lines.append("Direct exchanges")
        lines.append(index_text(value["direct"]))
    return "\n".join(lines or ["No exchanges on this page."])


def pending(call, identity, cursor):
    drafts = call("list_drafts", {})
    if not drafts["ok"]:
        return drafts
    admissions = {"items": [], "invitations": {"items": [], "next": None}}
    if identity["kind"] == "person":
        result = call("surface_admissions", {"cursor": cursor})
        if not result["ok"]:
            return result
        admissions = result["value"]
        for invitation in admissions["invitations"]["items"]:
            invitation["id"] = "invite:" + invitation["conversation"] + ":" + invitation["actor"]["id"]
    return {"ok": True, "value": {"drafts": drafts["value"], "admissions": admissions}}
