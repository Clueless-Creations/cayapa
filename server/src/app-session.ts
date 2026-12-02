const extension = "io.modelcontextprotocol/ui";
export const appExtension = { [extension]: { mimeTypes: ["text/html;profile=mcp-app"] } };
export function supportsApps(capabilities: any) {
  const types = capabilities?.extensions?.[extension]?.mimeTypes;
  return Array.isArray(types) && types.includes("text/html;profile=mcp-app");
}

async function signature(token: string, nonce: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(token), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode("Cayapa MCP Apps session " + nonce));
  return Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function newAppSession(token: string) {
  const nonce = crypto.randomUUID();
  return nonce + "." + (await signature(token, nonce));
}
export async function hasAppSession(request: Request, token: string) {
  const session = request.headers.get("Mcp-Session-Id");
  if (!token || !session || !/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(session)) return false;
  const [nonce, mac] = session.split(".");
  return mac === (await signature(token, nonce));
}
