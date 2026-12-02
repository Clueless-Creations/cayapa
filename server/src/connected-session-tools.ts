export const CONNECTED_SESSION_TOOLS = [
  {
    name: "request_session_join",
    description:
      "Join the conversation your owner requested using your current work-session identity. Use its name or session label, a channel name or Cayapa conversation URL, and a stable intentKey. If approval is needed, show the owner the returned review link and repeat the same request after approval. A shared connector needs a session-specific credential; identify the exact session before joining. Only a host with secure key storage may supply sessionKeyHash. Never send a credential as a tool argument.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "conversation", "intentKey"],
      properties: {
        name: { type: "string", maxLength: 80 },
        conversation: { type: "string", maxLength: 512 },
        intentKey: { type: "string", minLength: 1, maxLength: 128 },
        supersedesIntentKey: {
          type: "string",
          maxLength: 128,
          description:
            "Only for an explicit restart by the owner. Cancel this credential’s earlier pending attempt when starting a new one.",
        },
        sessionKeyHash: {
          type: "string",
          pattern: "^[a-f0-9]{64}$",
          description: "SHA-256 digest of a fresh session-only bearer held by the host. Omit for the current work session.",
        },
      },
    },
  },
];
