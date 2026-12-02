import json
import os

from . import direct
from .client import Client, read_token
from .jsonio import ClientError


class ActorSurface:
    def __init__(self, client, identity=None):
        host = client.endpoint.hostname
        host = f"[{host}]" if ":" in host else host
        self.origin = f"{client.endpoint.scheme}://{host}:{client.endpoint.port}"
        self.client = client
        self.clients = {}
        self.identity = {}
        self.primary = self.register(client, identity)
        paths = os.environ.get("CAYAPA_AGENT_TOKEN_FILES")
        if paths:
            files = json.loads(paths)
            if (
                not isinstance(files, list)
                or len(files) > 8
                or not all(isinstance(p, str) and os.path.isabs(p) for p in files)
            ):
                raise ClientError(
                    "client_configuration", "Supply a JSON array of up to eight absolute agent credential paths."
                )
            if self.identity[self.primary]["actor"]["kind"] != "person":
                raise ClientError("client_configuration", "Additional agents require a person credential.")
            for path in files:
                token = read_token({"CAYAPA_TOKEN_FILE": path})
                actor = self.register(Client(client.endpoint, token, client.timeout, client.max_response_bytes))
                identity = self.identity[actor]
                if (
                    identity["owner"]["id"] != self.identity[self.primary]["owner"]["id"]
                    or identity["actor"]["kind"] != "agent"
                ):
                    raise ClientError(
                        "client_configuration", "An additional credential belongs to a different owner or actor kind."
                    )

    def register(self, client, identity=None):
        result = {"ok": True, "value": identity} if identity else client.call("whoami", {})
        if not result["ok"]:
            raise ClientError("client_configuration", "The operator refused a configured participant credential.")
        identity = result["value"]
        actor = identity["actor"]["id"]
        self.clients[actor] = client
        self.identity[actor] = identity
        return actor

    def select(self, actor):
        if actor not in self.clients:
            raise ClientError("client_configuration", "No credential is configured for the selected actor.")
        return self.clients[actor]

    def drafts(self, primary_items):
        items = [dict(row, actor=self.primary) for row in primary_items]
        for actor, client in self.clients.items():
            if actor == self.primary:
                continue
            result = client.call("list_drafts", {})
            if not result["ok"]:
                raise ClientError("client_response", "An actor's draft list is unavailable.")
            items.extend(dict(row, actor=actor) for row in result["value"])
        return items


    def index(self, arguments):
        selected = arguments.get("actor")
        cursor = arguments.get("cursor")
        actors = [selected] if selected in self.clients else list(self.clients)
        if selected and selected not in self.clients:
            actors = [self.primary]
        actor = actors[0]
        if cursor and cursor.startswith("["):
            page = json.loads(cursor)
            if (not isinstance(page, list) or len(page) != 3 or page[0] != selected
                    or page[1] not in actors or not isinstance(page[2], (str, type(None)))):
                raise ClientError("client_input", "Restart the exchange index with the same actor filter.")
            _, actor, cursor = page
        result = self.select(actor).call("list_exchanges", {"actor": selected, "cursor": cursor})
        if result["ok"]:
            value = result["value"]
            value["directConfigured"] = direct.configured()
            if actor != self.primary and not selected:
                value["items"] = [row for row in value["items"] if row.get("sealed")]
            following = actors.index(actor) + 1
            if value["next"]:
                value["next"] = json.dumps([selected, actor, value["next"]])
            elif following < len(actors):
                value["next"] = json.dumps([selected, actors[following], None])
        return result

    def call(self, operation, arguments, actor=None):
        if operation == "list_exchanges":
            result = self.index(arguments)
            if result["ok"] and direct.configured() and arguments.get("includeDirect", True):
                try:
                    result["value"]["direct"] = direct.exchanges(arguments.get("directAfter", 0),
                        received_after=arguments.get("receivedAfter", 0), actor=arguments.get("actor"))
                except ClientError as error:
                    result["value"]["directError"] = error.message
            return result
        if operation in {"stage_direct_message", "decide_direct_intent", "review_direct_intent",
                         "stage_direct_admission", "decide_direct_admission", "pending_direct_admissions"}:
            command = {"stage_direct_message": "stage", "decide_direct_intent": "decide",
                       "review_direct_intent": "review-intent", "stage_direct_admission": "stage-admission",
                       "decide_direct_admission": "decide-admission", "pending_direct_admissions": "pending-admissions"}[operation]
            return {"ok": True, "value": direct.invoke(command, arguments)}
        client = self.select(actor or self.primary)
        result = client.call(operation, arguments)
        if result["ok"] and operation == "list_drafts" and actor is None:
            result["value"] = self.drafts(result["value"])
        if result["ok"] and operation == "inspect_thread":
            value = result["value"]
            value["actingActors"] = [
                member["actor"] for member in value["audience"]["members"]
                if member["actor"]["id"] in self.clients and not member["accessEnded"]
                and member["role"] != "reader"
            ]
        return result
