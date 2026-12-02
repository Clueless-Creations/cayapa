"""The optional MCP Apps adapter for the same actor service used by the CLI."""

import gzip
import json
import secrets
from importlib.resources import files

from mcp.server.apps import Apps, ResourceCsp, client_supports_apps
from mcp.server.mcpserver import MCPServer
from mcp.shared.exceptions import MCPError
from mcp.types import CallToolResult, TextContent

from typing import Literal

from . import direct, surfaces
from .jsonio import ClientError


def build_server(service):
    apps = Apps()
    html = gzip.decompress(files(__package__).joinpath("actor-view.html.gz").read_bytes()).decode()
    nonce = secrets.token_hex(20)
    html = html.replace("nonce-NONCE", "nonce-" + nonce).replace('nonce="NONCE"', f'nonce="{nonce}"')
    for view in ("index", "thread", "gate"):
        apps.add_html_resource("ui://cayapa/" + view, html, name="Cayapa " + view,
                               csp=ResourceCsp(connect_domains=[], resource_domains=[]))

    def result(name, operation, arguments, actor=None):
        try:
            envelope = service.call(operation, arguments, actor)
        except ClientError as error:
            envelope = error.result()
        if not envelope["ok"]:
            error = envelope["error"]
            return CallToolResult(content=[TextContent(type="text", text=error["message"])],
                                  structuredContent={"error": error}, isError=True)
        value = envelope["value"]
        data = dict(value) if isinstance(value, dict) else {"items": value}
        data["viewTool"] = name
        data.setdefault("profile", "durable-conversation/0.2")
        if "operator" not in data:
            data["operator"] = data.get("peerAddress", service.origin)
        if name == "list_exchanges":
            summary = surfaces.index_text(data)
        elif name == "get_conversation":
            summary = surfaces.thread_text(data)
        else:
            summary = json.dumps(data, ensure_ascii=True)
        return CallToolResult(content=[TextContent(type="text", text=summary)], structuredContent=data,
                              isError=data.get("outcome") in {"unknown", "rejected"} or "retryStopped" in data)

    shared = ["model", "app"]
    write = ["app"]

    @apps.tool(resource_uri="ui://cayapa/index", visibility=shared)
    def list_exchanges(actor: str | None = None, cursor: str | None = None, directAfter: int = 0, receivedAfter: int = 0) -> CallToolResult:
        """List authorized conversations and sealed exchange metadata."""
        return result("list_exchanges", "list_exchanges", {"actor": actor, "cursor": cursor, "directAfter": directAfter, "receivedAfter": receivedAfter})

    @apps.tool(resource_uri="ui://cayapa/thread", visibility=shared)
    def get_conversation(conversation: str, afterSeq: int = 0) -> CallToolResult:
        """Read an ordered page with explicit authors, audience and observed receipts."""
        return result("get_conversation", "inspect_thread", {"conversation": conversation, "afterSeq": afterSeq})

    @apps.tool(resource_uri="ui://cayapa/gate", visibility=shared)
    def stage_message(conversation: str, text: str, actor: str | None = None) -> CallToolResult:
        """Retain a draft for human review."""
        return result("stage_message", "stage_message", {"conversation": conversation, "text": text}, actor)

    person = service.identity[service.primary]["actor"]["kind"] == "person"
    gate = "ui://cayapa/gate"

    participant_tools = []
    if person:
        @apps.tool(resource_uri="ui://cayapa/thread", visibility=write)
        def send(conversation: str, text: str, intentKey: str, actor: str,
                 audience: list[str], draft: str) -> CallToolResult:
            """Send the reviewed draft as the selected actor to the confirmed audience."""
            return result("send", "send_reviewed", dict(conversation=conversation, text=text, intentKey=intentKey,
                          actor=actor, audience=audience, draft=draft), actor)

        @apps.tool(resource_uri=gate, visibility=write)
        def create_conversation(title: str, intentKey: str) -> CallToolResult:
            """Create the reviewed conversation."""
            return result("create_conversation", "create_conversation", dict(title=title, intentKey=intentKey))
    else:
        def send(conversation: str, intentKey: str, text: str | None = None, content: dict | None = None,
                 replyTo: str | None = None, corrects: str | None = None, mentions: list[str] | None = None,
                 attachments: list[str] | None = None, kind: str | None = None, replyExpectedBy: int | None = None,
                 actor: str | None = None, audience: list[str] | None = None, draft: str | None = None) -> CallToolResult:
            """Send as this participating agent, or submit an explicitly reviewed draft."""
            optional = dict(text=text, content=content, replyTo=replyTo, corrects=corrects, mentions=mentions,
                            attachments=attachments, kind=kind, replyExpectedBy=replyExpectedBy, actor=actor,
                            audience=audience, draft=draft)
            args = {"conversation": conversation, "intentKey": intentKey,
                    **{key: value for key, value in optional.items() if value is not None}}
            reviewed = any(key in args for key in ("actor", "audience", "draft"))
            return result("send", "send_reviewed" if reviewed else "send", args)

        def create_agent_conversation(title: str, targets: list[str], grantRevision: int, intentKey: str) -> CallToolResult:
            """Create under the agent's existing standing grant and its exact revision."""
            return result("create_agent_conversation", "create_agent_conversation",
                          dict(title=title, targets=targets, grantRevision=grantRevision, intentKey=intentKey))

        def read(conversation: str, afterSeq: int = 0, limit: int = 50) -> CallToolResult:
            """Read as this agent within its own membership and authorized history."""
            return result("read", "read", dict(conversation=conversation, afterSeq=afterSeq, limit=limit))

        def inbox(after: int = 0, limit: int = 50) -> CallToolResult:
            """Read the agent's authorized participant inbox."""
            return result("inbox", "inbox", dict(after=after, limit=limit))

        def collection_page(collection: str, grantRevision: int, cursor: str | None = None) -> CallToolResult:
            """List eligible creation targets under this agent's standing grant revision."""
            return result("collection_page", "collection_page",
                          dict(collection=collection, grantRevision=grantRevision, cursor=cursor))

        def get_creation_grant() -> CallToolResult:
            """Inspect the current agent's standing creation grant."""
            return result("get_creation_grant", "get_creation_grant", {})

        participant_tools = [send, create_agent_conversation, read, inbox, collection_page, get_creation_grant]

    @apps.tool(resource_uri=gate, visibility=shared)
    def open_new_thread_form() -> CallToolResult:
        """Show the authenticated creator and initial audience."""
        return result("open_new_thread_form", "whoami", {})

    @apps.tool(resource_uri=gate, visibility=shared)
    def list_drafts() -> CallToolResult:
        """List pending authorized drafts."""
        return result("list_drafts", "list_drafts", {})

    @apps.tool(resource_uri=gate, visibility=shared)
    def review_draft(id: str, actor: str | None = None) -> CallToolResult:
        """Review an immutable draft and current audience."""
        return result("review_draft", "review_draft", {"id": id}, actor)

    @apps.tool(resource_uri=gate, visibility=write)
    def reject_draft(id: str, actor: str | None = None) -> CallToolResult:
        """Reject the selected draft."""
        return result("reject_draft", "reject_draft", {"id": id}, actor)

    @apps.tool(resource_uri=gate, visibility=shared)
    def list_admissions(cursor: str | None = None) -> CallToolResult:
        """List incoming invitations and work-session requests awaiting review."""
        return result("list_admissions", "surface_admissions", {"cursor": cursor})

    @apps.tool(resource_uri=gate, visibility=shared)
    def review_admission(request: str) -> CallToolResult:
        """Inspect a session request and the resolved destination."""
        return result("review_admission", "review_session_join", {"request": request})

    @apps.tool(resource_uri=gate, visibility=write)
    def manage_admission(conversation: str, decision: Literal["approve", "reject"],
                         invitedActor: str | None = None, request: str | None = None) -> CallToolResult:
        """Apply the reviewed decision to the identified invitation or session request."""
        if bool(invitedActor) == bool(request):
            raise ValueError("Select exactly one invitation or session request.")
        if invitedActor:
            operation = "accept_invitation" if decision == "approve" else "decline_invitation"
            return result("manage_admission", operation, {"conversation": conversation, "actor": invitedActor})
        operation = "approve_session_join" if decision == "approve" else "decline_session_join"
        return result("manage_admission", operation, {"request": request, "conversation": conversation})

    if direct.configured():
        @apps.tool(resource_uri=gate, visibility=shared)
        def stage_direct_message(id: str, actor: str, peer: str, text: str, expiresAt: str) -> CallToolResult:
            """Stage an exact outgoing text for a pinned peer."""
            return result("review_direct", "stage_direct_message", dict(id=id, actor=actor, peer=peer, text=text, expiresAt=expiresAt))

        @apps.tool(resource_uri=gate, visibility=write)
        def review_direct_intent(id: str) -> CallToolResult:
            """Display the outgoing text explicitly staged for human review."""
            return result("review_direct", "review_direct_intent", {"id": id})

        @apps.tool(resource_uri=gate, visibility=write)
        def decide_direct_intent(id: str, actor: str, audience: list[str], bodySha256: str,
                                 decision: Literal["approve", "reject"]) -> CallToolResult:
            """Apply the human decision to the reviewed direct intent."""
            return result("decide_direct_intent", "decide_direct_intent",
                          dict(id=id, actor=actor, audience=audience, bodySha256=bodySha256, decision=decision))

        @apps.tool(resource_uri=gate, visibility=shared)
        def stage_direct_admission(id: str, peer: str, notBefore: int, expiresAt: int) -> CallToolResult:
            """Propose a local receiving grant for an already pinned peer, with Unix-second bounds."""
            return result("review_peer", "stage_direct_admission", dict(id=id, peer=peer, notBefore=notBefore, expiresAt=expiresAt))

        @apps.tool(resource_uri=gate, visibility=shared)
        def pending_direct_admissions(after: int = 0) -> CallToolResult:
            """Inspect local peer admission proposals."""
            return result("pending_direct_admissions", "pending_direct_admissions", {"after": after})

        @apps.tool(resource_uri=gate, visibility=write)
        def decide_direct_admission(id: str, actor: str, digest: str,
                                    decision: Literal["approve", "reject"]) -> CallToolResult:
            """Confirm the exact peer grant with local owner authority."""
            return result("review_peer", "decide_direct_admission", dict(id=id, actor=actor, digest=digest, decision=decision))

    human_tools = {binding.fn.__name__ for binding in apps.tools() if binding.meta["ui"]["visibility"] == write}

    async def visibility(ctx, call_next):
        if ctx.method == "tools/call" and ctx.params.get("name") in human_tools and not client_supports_apps(ctx):
            raise MCPError(-32602, "Human review requires an Apps host")
        return await call_next(ctx)

    server = MCPServer("Cayapa", extensions=[apps], middleware=[visibility])
    for participant_tool in participant_tools:
        server.add_tool(participant_tool)
    return server
