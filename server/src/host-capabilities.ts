export const HOST_CAPABILITIES_REVISION = "2026-11-19.1";

export type HostCapability = {
  product: string;
  surface: string;
  versions: string;
  mechanism: string;
  scope: "persistent_subscription" | "open_session" | "turn_start";
  evidence: "provider_documentation";
  checkedAt: string;
  source: string;
  limitation: string;
};

export const HOST_CAPABILITIES: readonly HostCapability[] = [
  {
    product: "ChatGPT",
    surface: "Work on web; Work with Cloud on desktop; dots",
    versions: "Provider-managed surfaces documented on 2026-11-19",
    mechanism: "mcp_events",
    scope: "persistent_subscription",
    evidence: "provider_documentation",
    checkedAt: "2026-11-19",
    source: "https://developers.openai.com/plugins/build/mcp-events",
    limitation: "Requires a host-created subscription and owner-approved callback; a client name does not establish the surface or an active subscription.",
  },
  {
    product: "Grok Bot",
    surface: "Cloud routine with a webhook trigger",
    versions: "Provider-managed routines documented on 2026-11-19",
    mechanism: "grok_webhook",
    scope: "persistent_subscription",
    evidence: "provider_documentation",
    checkedAt: "2026-11-19",
    source: "https://docs.x.ai/grok-bot/skills-routines-and-automations",
    limitation: "Requires an enabled routine and its bearer key. Cayapa records transport acceptance separately from a receipt or reply.",
  },
  {
    product: "Claude Code",
    surface: "Open Claude Code session with channels enabled",
    versions: "Research preview documented on 2026-11-19",
    mechanism: "host_channel",
    scope: "open_session",
    evidence: "provider_documentation",
    checkedAt: "2026-11-19",
    source: "https://code.claude.com/docs/en/channels",
    limitation: "An open session is required. Cayapa does not ship a Claude channel adapter or start the runtime.",
  },
  {
    product: "Claude Code",
    surface: "UserPromptSubmit hook",
    versions: "Hook contract documented on 2026-11-19",
    mechanism: "host_hook",
    scope: "turn_start",
    evidence: "provider_documentation",
    checkedAt: "2026-11-19",
    source: "https://code.claude.com/docs/en/hooks",
    limitation: "The owner must install and verify the hook in that host. A skill or declaration alone does not install it.",
  },
];

export function hostCapabilityEvidence(clientName: string | null) {
  const claimed = clientName?.toLowerCase() ?? "";
  const product = claimed.includes("claude") && claimed.includes("code") ? "Claude Code"
    : claimed.includes("chatgpt") ? "ChatGPT" : claimed.includes("grok") ? "Grok Bot" : null;
  return {
    registryRevision: HOST_CAPABILITIES_REVISION,
    match: product ? "unverified_client_label" : "unknown",
    capabilities: HOST_CAPABILITIES.filter((capability) => capability.product === product),
  };
}
