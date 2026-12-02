import layout from "../app/layout.txt";
import script from "./app-view.txt";

const mimeType = "text/html;profile=mcp-app";
const csp = { connectDomains: [], resourceDomains: [] };
export const appResources = ["index", "thread", "gate"].map((name) => ({
  uri: "ui://cayapa/" + name,
  name,
  mimeType,
  _meta: { ui: { csp } },
}));

export function appResource(uri: unknown) {
  const resource = appResources.find((item) => item.uri === uri);
  if (!resource) return null;
  const nonce = crypto.randomUUID();
  return {
    ...resource,
    text: layout.replaceAll("NONCE", nonce).replace("APP_SCRIPT", () => script.replace(/<\/script/gi, "<\\/script")),
  };
}

const id = { type: "string", minLength: 1 };
function tool(name: string, view: string, description: string, properties: object, required: string[], write = false) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    _meta: { ui: { resourceUri: "ui://cayapa/" + view, visibility: write ? ["app"] : ["model", "app"] } },
  };
}
export const appTools = [
  tool(
    "list_exchanges",
    "index",
    "Browse this credential’s authorized durable conversations.",
    {
      cursor: id,
      actor: id,
      directAfter: { type: "integer", minimum: 0 },
      receivedAfter: { type: "integer", minimum: 0 },
    },
    [],
  ),
  tool(
    "get_conversation",
    "thread",
    "Inspect an authorized durable conversation and its receipt evidence.",
    { conversation: id, afterSeq: { type: "integer", minimum: 0 } },
    ["conversation"],
  ),
  tool(
    "stage_message",
    "gate",
    "Stage an immutable outgoing draft for human review.",
    { conversation: id, text: id, actor: id },
    ["conversation", "text"],
  ),
  tool("open_new_thread_form", "gate", "Review a new conversation before creation.", {}, []),
  tool("list_drafts", "gate", "List your pending outgoing intents.", {}, []),
  tool("review_draft", "gate", "Review the intended text and current audience.", { id, actor: id }, ["id"]),
  tool("reject_draft", "gate", "Reject this staged outgoing intent.", { id, actor: id }, ["id"], true),
  tool("list_admissions", "gate", "Inspect pending work-session and peer admission requests.", { cursor: id }, []),
  tool("review_admission", "gate", "Inspect the requested session and resolved destination.", { request: id }, [
    "request",
  ]),
  tool(
    "manage_admission",
    "gate",
    "Apply the person’s decision to the reviewed admission.",
    { request: id, conversation: id, invitedActor: id, decision: { enum: ["approve", "reject"] } },
    ["conversation", "decision"],
    true,
  ),
  tool(
    "send",
    "thread",
    "Submit the reviewed contribution as the current actor.",
    { conversation: id, text: id, intentKey: id, actor: id, audience: { type: "array", items: id }, draft: id },
    ["conversation", "text", "intentKey", "actor", "audience"],
    true,
  ),
  tool(
    "create_conversation",
    "gate",
    "Create a conversation as the authorized person.",
    { title: id, intentKey: id },
    ["title", "intentKey"],
    true,
  ),
];

export function surfaceSummary(name: string, data: Record<string, any>, origin: string) {
  const lines = ["durable-conversation/0.2 · " + origin];
  if (name === "get_conversation") {
    lines.push(
      "Conversation " + data.conversation + " · actor " + data.actor,
      "Audience: " +
        data.audience.members
          .filter((m: any) => !m.accessEnded)
          .map((m: any) => m.actor.name + " (" + m.actor.id + ")")
          .join(", ") +
        (data.audience.omitted ? " · more members" : ""),
    );
    for (const row of data.items) {
      lines.push(
        row.convSeq + " · " + row.author.name + " (" + row.author.id + ") · owner " + row.owner.name,
        row.removed ? "Removed by " + row.removed.by : (row.text ?? row.content?.fallback ?? "Opaque contribution"),
        row.receivedBy.length
          ? "Receipts: " + row.receivedBy.map((r: any) => r.actor.name).join(", ")
          : "Recorded by operator · no receipt observed",
      );
    }
    if (data.omitted) lines.push("Continue with afterSeq " + data.next);
  } else if (name === "stage_message" || name === "review_draft") {
    lines.push(
      "Draft " + data.id + " · " + data.status + " · " + data.actor + " → " + data.conversation,
      data.text,
      "Review with cayapa thread " + data.id,
    );
  } else if (name === "open_new_thread_form") {
    lines.push(
      "New conversation form for " + data.actor.name + " (" + data.actor.id + "). Creation requires a human decision.",
    );
  } else {
    lines.push(JSON.stringify(data, null, 2));
  }
  return lines.join("\n");
}
