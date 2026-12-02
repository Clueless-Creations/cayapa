export const ATTENTION_EVENT = "cayapa.attention.requested";

export const EVENTS = [{
  name: ATTENTION_EVENT,
  description: "A new contribution addresses this actor. Delivery requests attention; it does not grant authority to act or confirm that the contribution was read.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: { conversation: { type: "string", description: "Optionally restrict attention to this visible conversation." } },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: { contributionId: { type: "string" }, conversationId: { type: "string" }, actorId: { type: "string" } },
    required: ["contributionId", "conversationId", "actorId"],
    additionalProperties: false,
  },
}];
