import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { collectionCapabilities } from "../src/collection-contract";
import { creationCapabilities } from "../src/creation-policy";
import type { Result } from "../src/operator";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const fetchWorker = (path: string, init?: RequestInit) => worker.fetch(new Request(BASE + path, init));
const post = (path: string, token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  fetchWorker(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify(body),
  });

let bootstrapped: Promise<any> | null = null;
async function setup() {
  bootstrapped ??= post("/admin/bootstrap", "test-admin-token", { name: "Eduardo" }).then(async (boot) => {
    expect(boot.status).toBe(200);
    return (await boot.json<any>()).value;
  });
  const owner = await bootstrapped;
  const api = async (token: string, op: string, args: unknown = {}) => (await post(`/v0/${op}`, token, args)).json<any>();
  const enroll = async (name: string) => {
    const { value } = await api(owner.token, "enroll_agent", { name });
    const issued = await api(owner.token, "issue_token", { actor: value.actorId });
    return { id: value.actorId as string, token: issued.value.token as string };
  };
  const mcp = async (token: string, method: string, params: unknown = {}, id: number | null = 1) =>
    post("/mcp", token, { jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }, { Accept: "application/json, text/event-stream" });
  return { owner, api, enroll, mcp };
}

describe("admin bootstrap", () => {
  it("creates the first owner once and refuses wrong or missing admin tokens and bad names", async () => {
    expect((await post("/admin/bootstrap", "wrong", { name: "X" })).status).toBe(401);
    expect((await post("/admin/bootstrap", null, { name: "X" })).status).toBe(401);
    if (!bootstrapped) expect((await post("/admin/bootstrap", "test-admin-token", { name: "" })).status).toBe(400);
    await setup();
    expect((await post("/admin/bootstrap", "test-admin-token", { name: "Second" })).status).toBe(409);
  });
});

describe("HTTP binding", () => {
  it("serves health and maps errors to status codes", async () => {
    const health = await fetchWorker("/health");
    expect(await health.json()).toMatchObject({ ok: true, service: "cayapa" });
    const { owner } = await setup();
    expect((await post("/v0/whoami", null, {})).status).toBe(401);
    expect((await post("/v0/whoami", "cyp_bogus", {})).status).toBe(401);
    expect((await post("/v0/read", owner.token, { conversation: "cnv_nope" })).status).toBe(404);
    expect((await post("/v0/send", owner.token, { conversation: 1 })).status).toBe(400);
    expect((await fetchWorker("/v0/whoami")).status).toBe(405);
    const huge = "x".repeat(70000);
    expect((await post("/v0/send", owner.token, { conversation: "c", text: huge, intentKey: "big" })).status).toBe(413);
    expect((await post("/mcp", owner.token, { jsonrpc: "2.0", id: 1, method: "ping", params: { huge } })).status).toBe(413);
  });
});

describe("MCP binding", () => {
  it("initializes, advertises explicit creation tools and keeps ordinary owner administration outside MCP", async () => {
    const { owner, mcp } = await setup();
    expect((await post("/mcp", null, { jsonrpc: "2.0", id: 1, method: "initialize" })).status).toBe(401);
    expect((await mcp("cyp_garbage", "initialize", { protocolVersion: "2025-06-18" })).status).toBe(401);
    const init = await (await mcp(owner.token, "initialize", { protocolVersion: "2025-06-18" })).json<any>();
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "cayapa" } });
    expect((await mcp(owner.token, "notifications/initialized", {}, null)).status).toBe(202);
    const names = (await (await mcp(owner.token, "tools/list")).json<any>()).result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["whoami","create_conversation","send","list_exchanges","stage_message","review_draft","manage_admission"]));
    expect(names).not.toContain("create_agent_conversation");
    expect(new Set(names).size).toBe(names.length);
    const owned = await (await mcp(owner.token, "tools/call", { name: "enroll_agent", arguments: { name: "x" } })).json<any>();
    expect(owned.error.code).toBe(-32602);
  });

  it("protects human surface history, projected receipts, staged decisions and removed content", async () => {
    const { owner, api, enroll, mcp } = await setup();
    const agent = await enroll("Inspector");
    const outsider = await enroll("Other session");
    const {value:room} = await api(owner.token,"create_conversation",{title:"Inspect"});
    const conversation = room.id;
    await api(owner.token,"invite",{conversation,actor:agent.id});
    const appRpc = (token:string,method:string,params:object,session?:string) =>
      post("/mcp/apps",token,{jsonrpc:"2.0",id:1,method,params},session?{"Mcp-Session-Id":session}:{});
    const init = await appRpc(agent.token,"initialize",{capabilities:{extensions:{"io.modelcontextprotocol/ui":{mimeTypes:["text/html;profile=mcp-app"]}}}});
    const session = init.headers.get("Mcp-Session-Id")!;
    const call = async (token:string,name:string,args:object) => (await (await appRpc(token,"tools/call",{name,arguments:args},session)).json<any>()).result;
    expect((await (await appRpc(owner.token,"tools/call",{name:"send_message"},session)).json<any>()).error.code).toBe(-32602);
    const catalog = (await (await appRpc(agent.token,"tools/list",{},session)).json<any>()).result.tools;
    const textCatalog = (await (await appRpc(agent.token,"tools/list",{})).json<any>()).result.tools;
    expect(textCatalog.map((tool:any)=>tool.name)).not.toContain("send_message");
    for (const name of ["send","send_message","create_conversation","manage_admission"]) {
      expect((await (await appRpc(owner.token,"tools/call",{name,arguments:{}})).json<any>()).error.code).toBe(-32602);
    }
    expect(textCatalog).toEqual(catalog);
    expect(catalog.map((t:any)=>t.name)).toEqual(expect.arrayContaining(["send","create_agent_conversation","inbox","read","stage_message","review_draft"]));
    expect(catalog.map((t:any)=>t.name)).not.toContain("create_conversation");
    for (const name of ["manage_admission","reject_draft"])
      expect(catalog.find((t:any)=>t.name===name)._meta.ui.visibility).toEqual(["app"]);
    const main = await (await mcp(agent.token,"tools/list")).json<any>();
    expect(main.result.tools).toEqual(catalog);
    const resources = await (await mcp(agent.token,"resources/list")).json<any>();
    expect(resources.result.resources.map((r:any)=>r.uri)).toEqual(["ui://cayapa/index","ui://cayapa/thread","ui://cayapa/gate"]);
    const resource = (await (await appRpc(owner.token,"resources/read",{uri:"ui://cayapa/thread"})).json<any>()).result.contents[0];
    expect(resource.mimeType).toBe("text/html;profile=mcp-app");
    expect(resource.text).toContain("connect-src 'none'");
    const index = await call(owner.token,"list_exchanges",{});
    expect(index.structuredContent.items.some((r:any)=>r.id===conversation)).toBe(true);
    const staged = await call(agent.token,"stage_message",{conversation,text:"reviewed body"});
    expect(staged.isError).toBe(false);
    const draft = staged.structuredContent;
    const send = {conversation,text:draft.text,actor:agent.id,draft:draft.id,intentKey:draft.id,
      audience:draft.audience.members.map((m:any)=>m.actor.id)};
    expect((await call(agent.token,"send_message",{...send,audience:[]})).isError).toBe(true);
    const sent = await call(agent.token,"send",send);
    expect(sent.isError).toBe(false);
    const exchanges = await call(owner.token,"list_exchanges",{});
    expect(exchanges.structuredContent.items.find((row:any)=>row.id===conversation).delivery.preview).toBe("reviewed body");
    const read = await call(agent.token,"get_conversation",{conversation});
    expect(read.content[0].text).toContain("reviewed body");
    expect(read.structuredContent.items[0]).toMatchObject({author:{id:agent.id},receivedBy:[],removed:null});
    const denied = await call(outsider.token,"get_conversation",{conversation});
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain("reviewed body");
    await api(agent.token,"retract",{contribution:sent.structuredContent.id});
    expect(JSON.stringify(await call(owner.token,"list_exchanges",{}))).not.toContain("reviewed body");
    const removed = await call(agent.token,"get_conversation",{conversation});
    expect(removed.structuredContent.items[0].removed).toBeTruthy();
    expect(removed.content[0].text).toContain("Removed by author");
    expect(removed.content[0].text).toContain("no receipt observed");
    expect(JSON.stringify(removed)).not.toContain("reviewed body");
    await api(owner.token,"leave",{conversation});
    expect((await call(agent.token,"get_conversation",{conversation})).isError).toBe(true);
    const sealed = await call(agent.token,"list_exchanges",{});
    expect(sealed.structuredContent.items.find((row:any)=>row.id===conversation)).toEqual({
      id:conversation,sealed:true,actors:[{id:agent.id,kind:"agent"}],delivery:null
    });
    expect(JSON.stringify(sealed)).not.toContain("reviewed body");
  });

  it("shares one history with HTTP, in both directions", async () => {
    const { owner, api, enroll, mcp } = await setup();
    const grok = await enroll("Grok bot");
    const claude = await enroll("Claude Code");
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Test" });
    for (const a of [grok, claude]) await api(owner.token, "invite", { conversation: conv.id, actor: a.id });

    const viaHttp = await api(grok.token, "send", { conversation: conv.id, text: "hello from HTTP", intentKey: "g1" });
    expect(viaHttp.ok).toBe(true);
    const inbox = await (await mcp(claude.token, "tools/call", { name: "inbox", arguments: {} })).json<any>();
    expect(inbox.result.isError).toBe(false);
    expect(inbox.result.structuredContent.items[0]).toMatchObject({ id: viaHttp.value.id, author: { name: "Grok bot" }, owner: { name: "Eduardo" } });

    const viaMcp = await (await mcp(claude.token, "tools/call", { name: "send", arguments: { conversation: conv.id, text: "hi back", intentKey: "c1", replyTo: viaHttp.value.id } })).json<any>();
    const back = await api(grok.token, "inbox");
    expect(back.value.items.map((c: any) => [c.id, c.replyTo])).toEqual([[viaMcp.result.structuredContent.id, viaHttp.value.id]]);

    const failed = await (await mcp(claude.token, "tools/call", { name: "read", arguments: { conversation: "cnv_nope" } })).json<any>();
    expect([failed.result.isError, failed.result.structuredContent.error.code]).toEqual([true, "not_found"]);
  });
});

describe("CLU-1793: files across browser, HTTP and MCP", () => {
  it("publishes two private uploads once and checks the original contribution on every read", async () => {
    const { owner, api, enroll, mcp } = await setup();
    const agent = await enroll("File reader");
    const { value: room } = await api(owner.token, "create_conversation", { title: "File review" });
    await api(owner.token, "invite", { conversation: room.id, actor: agent.id });
    const cookie = (await fetchWorker("/login", { method: "POST", redirect: "manual", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: owner.token }).toString() })).headers.getSetCookie()[0].split(";")[0];
    const pane = "/c/" + room.id;
    const file = "A".repeat(32_768);
    const upload = pane + "/attachments?intentKey=file-proof&name=handover.txt&size=" + file.length;
    const put = (origin: string) => fetchWorker(upload, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "text/plain" }, body: file });
    expect((await put("https://elsewhere.test")).status).toBe(403);
    const staged = await put(BASE);
    expect(staged.status).toBe(200);
    const { id } = await staged.json<{ id: string }>();
    const get = (token: string) => fetchWorker("/attachments/" + id, { headers: { Authorization: "Bearer " + token } });
    expect((await get(owner.token)).status).toBe(404);
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ9sAAAAASUVORK5CYII=";
    const image = (await api(owner.token, "attachment_start", { conversation: room.id, intentKey: "image-proof", name: "map.png", mediaType: "image/png", size: atob(png).length })).value;
    expect((await api(owner.token, "attachment_write", { id: image.id, offset: 0, data: png })).ok).toBe(true);
    const body = new URLSearchParams([["intentKey", "multi-file"], ["text", "**Review**"], ["format", "markdown"], ["mention", agent.id], ["attachment", id], ["attachment", image.id]]);
    for (let i = 0; i < 2; i++) expect((await fetchWorker(pane, { method: "POST", redirect: "manual", headers: { Origin: BASE, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() })).status).toBe(303);
    const messages = (await api(agent.token, "read", { conversation: room.id })).value.items;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ mentions: [agent.id], attachments: [{ id, name: "handover.txt" }, { id: image.id, name: "map.png" }] });
    const raw = await get(agent.token);
    expect(raw.headers.get("Cache-Control")).toContain("no-store");
    expect(raw.headers.get("Content-Disposition")).toContain("attachment;");
    expect(await raw.text()).toBe(file);
    const preview = await fetchWorker("/attachments/" + image.id + "?preview=1", { headers: { Cookie: cookie } });
    expect(preview.headers.get("Content-Disposition")).toContain("inline;");
    expect(btoa(String.fromCharCode(...new Uint8Array(await preview.arrayBuffer())))).toBe(png);
    const readPart = async (offset: number) => (await (await mcp(agent.token, "tools/call", { name: "attachment_read", arguments: { id, offset } })).json<any>()).result;
    const first = (await readPart(0)).structuredContent;
    expect(first.next).toBe(24_576);
    expect(atob(first.data) + atob((await readPart(first.next)).structuredContent.data)).toBe(file);
    expect((await api(owner.token, "retract", { contribution: messages[0].id })).ok).toBe(true);
    expect((await get(agent.token)).status).toBe(404);
    expect((await readPart(first.next)).isError).toBe(true);
    body.set("intentKey", "retry-expired-file");
    const retry = () => fetchWorker(pane, { method: "POST", redirect: "manual", headers: { Origin: BASE, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
    expect(await (await retry()).text()).toContain('name="clearAttachments"');
    body.set("clearAttachments", "on");
    expect((await retry()).status).toBe(303);
    const last = (await api(agent.token, "read", { conversation: room.id })).value.items.at(-1);
    expect(last.content.data).toBe("**Review**");
    expect(last.mentions).toEqual([agent.id]);
    expect(last.attachments).toBeUndefined();
  });
});

describe("ADR-0023: content across real bindings", () => {
  it("I1/I7/I13/ADR-0028: both bindings preserve opaque data without a surface or required attention vocabulary", async () => {
    const { owner, api, enroll, mcp } = await setup();
    const advertised = await (await fetchWorker("/capabilities")).json<any>();
    expect(advertised).toEqual({ protocolVersion: "0.2", capabilities: { ownerInbox: { version: "1" }, attachments: { version: "1", maxFiles: 4, maxBytes: 4194304, partBytes: 24576, mediaTypes: ["image/png","image/jpeg","application/pdf","text/plain","text/markdown"] }, content: { encodings: ["utf-8", "base64"], maxEnvelopeBytes: 8192 }, collectionPage: collectionCapabilities(), agentCreation: creationCapabilities() } });
    expect((await post("/capabilities", null, {})).status).toBe(405);
    expect((await api(owner.token, "whoami")).value).toMatchObject(advertised);
    const identity = await (await mcp(owner.token, "tools/call", { name: "whoami", arguments: {} })).json<any>();
    expect(identity.result.structuredContent).toMatchObject(advertised);
    const schemaAgent = await enroll("Schema agent");
    const schema = (await (await mcp(schemaAgent.token, "tools/list")).json<any>()).result.tools.find((tool: any) => tool.name === "send").inputSchema;
    expect(schema).toMatchObject({ required: ["conversation", "intentKey"], oneOf: [{ required: ["text"] }, { required: ["content"] }], additionalProperties: false });
    expect(schema.properties.content.properties.encoding.enum).toEqual(advertised.capabilities.content.encodings);
    const instructions = (await (await mcp(owner.token, "initialize", { protocolVersion: "2025-06-18" })).json<any>()).result.instructions;
    expect(instructions).toContain("exactly one of text or content");
    const skill = await (await fetchWorker("/skills/cayapa-participate")).text();
    const prompt = (await (await mcp(owner.token, "prompts/get", { name: "cayapa-participate" })).json<any>()).result.messages[0].content.text;
    expect(skill).toContain(prompt);
    expect(prompt).toContain("Opaque application content");

    const first = await enroll("Opaque HTTP sender");
    const second = await enroll("Opaque MCP sender");
    const { value: conversation } = await api(owner.token, "create_conversation", { title: "Headless content" });
    for (const actor of [first, second]) await api(owner.token, "invite", { conversation: conversation.id, actor: actor.id });
    const content = { mediaType: "application/json", encoding: "utf-8", data: ' \n{"future":{"opaque":true},"text":"💬\\u0000","owner":"forged","kind":"handoff","mentions":["act_outsider"],"requiredExtension":"future","received":true} ' };
    const sent = await api(first.token, "send", { conversation: conversation.id, intentKey: "opaque-http", content });
    expect(sent.ok).toBe(true);
    expect(sent.deliveryForecast).toEqual([]);
    expect((await api(second.token, "whoami")).pendingForYou).toMatchObject({ count: 0, awaitingReply: 0 });
    const inbox = (await (await mcp(second.token, "tools/call", { name: "inbox", arguments: {} })).json<any>()).result;
    expect(inbox.isError).toBe(false);
    expect(inbox.structuredContent.items[0]).toMatchObject({ id: sent.value.id, text: null, content, protocolVersion: "0.2", author: { id: first.id }, owner: { id: owner.ownerId } });
    expect(JSON.parse(inbox.content[0].text).items[0].content).toEqual(content);
    expect(inbox.structuredContent.items[0]).toMatchObject({ kind: "fyi", mentions: [], replyExpectedBy: null, receivedBy: [] });
    const binary = { mediaType: "application/octet-stream", encoding: "base64", data: btoa(String.fromCharCode(0, 255, 128, 10)), fallback: "A binary reply" };
    const reply = (await (await mcp(second.token, "tools/call", { name: "send", arguments: { conversation: conversation.id, intentKey: "opaque-mcp", content: binary, replyTo: sent.value.id } })).json<any>()).result;
    expect(reply.isError).toBe(false);
    const back = await api(first.token, "inbox");
    expect(back.value.items).toHaveLength(1);
    expect(back.value.items[0]).toMatchObject({ id: reply.structuredContent.id, text: null, content: binary, replyTo: sent.value.id });
    const declined = (await (await mcp(first.token, "tools/call", { name: "send", arguments: { conversation: conversation.id, intentKey: "unsupported-field", content, requiredExtension: "future" } })).json<any>()).result;
    expect(declined.isError).toBe(true);
    expect(declined.structuredContent.error.code).toBe("invalid");
    expect((await post("/v0/send", first.token, { conversation: conversation.id, intentKey: "mixed-form", content, text: "Unsafe downgrade" })).status).toBe(400);
    expect((await post("/v0/send", first.token, { conversation: conversation.id, intentKey: "unsupported-field", content, kind: "future" })).status).toBe(400);
    expect((await api(first.token, "read", { conversation: conversation.id })).value.items).toHaveLength(2);
    const retry = (await (await mcp(first.token, "tools/call", { name: "send", arguments: { conversation: conversation.id, intentKey: "unsupported-field", content } })).json<any>()).result;
    expect(retry.structuredContent).toMatchObject({ convSeq: 3, duplicate: false });
    const repeated = await api(first.token, "send", { conversation: conversation.id, intentKey: "unsupported-field", content });
    expect(repeated.value).toMatchObject({ id: retry.structuredContent.id, convSeq: 3, duplicate: true });
  });

  it("Send/ADR-0023: malformed raw UTF-8 fails both entrances without substituting body bytes or consuming the intent", async () => {
    const { owner, api } = await setup();
    const { value: conversation } = await api(owner.token, "create_conversation", { title: "Raw byte validation" });
    const input = { conversation: conversation.id, intentKey: "raw-invalid", content: { mediaType: "text/plain", encoding: "utf-8", data: "MALFORMED" } };
    const malformed = (value: unknown) => {
      const serialized = JSON.stringify(value);
      const marker = serialized.indexOf("MALFORMED");
      const prefix = new TextEncoder().encode(serialized.slice(0, marker));
      const suffix = new TextEncoder().encode(serialized.slice(marker + "MALFORMED".length));
      const bytes = new Uint8Array(prefix.length + 2 + suffix.length);
      bytes.set(prefix);
      bytes.set([0xc3, 0x28], prefix.length);
      bytes.set(suffix, prefix.length + 2);
      return bytes;
    };
    const headers = { "Content-Type": "application/json", Authorization: "Bearer " + owner.token, Accept: "application/json, text/event-stream" };
    const http = await fetchWorker("/v0/send", { method: "POST", headers, body: malformed(input) });
    expect(http.status).toBe(400);
    expect(await http.json()).toMatchObject({ ok: false, error: { code: "invalid" }, requestId: expect.any(String) });
    const mcp = await fetchWorker("/mcp", { method: "POST", headers, body: malformed({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: input } }) });
    expect(mcp.status).toBe(400);
    expect(await mcp.json()).toMatchObject({ error: { code: -32700 } });
    expect((await api(owner.token, "read", { conversation: conversation.id })).value.items).toEqual([]);
    expect((await api(owner.token, "send", input)).value).toMatchObject({ duplicate: false, convSeq: 1 });
  });

  it("I3/I7/ADR-0005: HTML and activity use inert fallbacks and never display removed body data", async () => {
    const { owner, api } = await setup();
    const { value: home } = await api(owner.token, "create_cayapa", { name: "Content display" });
    const { value: conversation } = await api(owner.token, "create_conversation", { title: "Content view", cayapa: home.id });
    const login = await fetchWorker("/login", { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" }, body: "token=" + encodeURIComponent(owner.token), redirect: "manual" });
    const headers = { Cookie: login.headers.get("Set-Cookie")!.split(";")[0] };
    const page = async (path: string) => (await fetchWorker(path, { headers })).text();
    await api(owner.token, "send", { conversation: conversation.id, intentKey: "display-plain", content: { mediaType: "text/plain", encoding: "utf-8", data: "<script>OPAQUE-PLAIN</script>" } });
    const fallback = { mediaType: "text/html", encoding: "utf-8", data: "DO-NOT-RENDER-RAW-HTML", fallback: '<img src="https://not-fetched.example/image" onerror="alert(1)"> Summary' };
    await api(owner.token, "send", { conversation: conversation.id, intentKey: "display-summary", content: fallback });
    const homeBefore = await page("/cayapas/" + home.id + "/home");
    expect(homeBefore).toContain("Summary from sender");
    expect(homeBefore).toContain("&lt;img");
    expect(homeBefore).not.toContain("DO-NOT-RENDER-RAW-HTML");
    await api(owner.token, "send", { conversation: conversation.id, intentKey: "display-unknown", content: { mediaType: "application/octet-stream", encoding: "base64", data: "AP+A" } });
    const html = await page("/c/" + conversation.id);
    expect(html).toContain("&lt;script&gt;OPAQUE-PLAIN&lt;/script&gt;");
    expect(html).toContain("&lt;img");
    expect(html).toContain("Summary from sender · text/html");
    expect(html).toContain("This message uses a format this view can&#39;t display.");
    expect(html).toContain("application/octet-stream");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('<img src="https://not-fetched.example');
    expect(html).not.toContain("DO-NOT-RENDER-RAW-HTML");
    expect(html).not.toContain("AP+A");
    expect(await page("/cayapas/" + home.id + "/home")).toContain("This message uses a format this view can&#39;t display.");
    const removable = await api(owner.token, "send", { conversation: conversation.id, intentKey: "display-removed", content: { mediaType: "application/json", encoding: "utf-8", data: "REMOVED-BODY-MARKER", fallback: "REMOVED-FALLBACK-MARKER" } });
    await api(owner.token, "retract", { contribution: removable.value.id });
    for (const path of ["/c/" + conversation.id, "/cayapas/" + home.id + "/home"]) {
      const removed = await page(path);
      expect(removed).not.toContain("REMOVED-BODY-MARKER");
      expect(removed).not.toContain("REMOVED-FALLBACK-MARKER");
    }
  });
});

describe("HTML binding", () => {
  it("signs in with a token, escapes content and refuses cross-site posts", async () => {
    const { owner, api } = await setup();
    const { value: conv } = await api(owner.token, "create_conversation", { title: "<b>Title</b>" });
    await api(owner.token, "send", { conversation: conv.id, text: "<script>alert(1)</script>", intentKey: "h1" });

    const bad = await fetchWorker("/login", { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" }, body: "token=nope" });
    expect(bad.status).toBe(401);
    const login = await fetchWorker("/login", {
      method: "POST",
      headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
      body: `token=${encodeURIComponent(owner.token)}`,
      redirect: "manual",
    });
    expect(login.status).toBe(303);
    const cookie = login.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    const session = cookie.split(";")[0];

    const thread = await fetchWorker(`/c/${conv.id}`, { headers: { Cookie: session } });
    const html = await thread.text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(thread.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(thread.headers.get("Referrer-Policy")).toBe("same-origin");

    const crossSite = await fetchWorker(`/c/${conv.id}`, {
      method: "POST",
      headers: { Cookie: session, Origin: "https://evil.test", "Content-Type": "application/x-www-form-urlencoded" },
      body: "text=hi&intentKey=x1",
    });
    expect(crossSite.status).toBe(403);
    const sameSite = await fetchWorker(`/c/${conv.id}`, {
      method: "POST",
      headers: { Cookie: session, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
      body: "text=hi+from+the+browser&intentKey=x2",
      redirect: "manual",
    });
    expect(sameSite.status).toBe(303);
    expect((await api(owner.token, "read", { conversation: conv.id })).value.items[1].text).toBe("hi from the browser");
  });
});

describe("HTML history window", () => {
  it("I3/I5: keeps the newest complete byte-bounded window and traverses all authorized history", async () => {
    const { owner, api, enroll } = await setup();
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Escaped history" });
    const writers = [await enroll("W1"), await enroll("W2"), await enroll("W3"), await enroll("W4")];
    const late = await enroll("Late reader");
    const outsider = await enroll("History outsider");
    for (const w of writers) await api(owner.token, "invite", { conversation: conv.id, actor: w.id });
    const filler = '"\\\u0001'.repeat(2500);
    for (let i = 1; i <= 105; i++) {
      if (i === 86) expect((await api(owner.token, "invite", { conversation: conv.id, actor: late.id, role: "reader", history: "new" })).ok).toBe(true);
      const sent = await api(writers[i % 4].token, "send", { conversation: conv.id, text: `message ${i} ${filler}`, intentKey: `long-${i}` });
      expect(sent.ok).toBe(true);
    }
    const first = (await api(owner.token, "read", { conversation: conv.id, afterSeq: 5 })).value;
    expect(first.omitted?.reason).toBe("bytes");
    expect(first.items.length).toBeLessThan(100 / 16);
    const session = async (token: string) => {
      const login = await fetchWorker("/login", {
        method: "POST",
        headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
        body: `token=${encodeURIComponent(token)}`,
        redirect: "manual",
      });
      expect(login.status).toBe(303);
      return login.headers.get("Set-Cookie")!.split(";")[0];
    };
    const visibleNumbers = (html: string) => [...html.matchAll(/message (\d+) /g)].map((match) => Number(match[1]));
    const thread = (cookie: string, path = `/c/${conv.id}`) => fetchWorker(path, { headers: { Cookie: cookie } });
    const ownerCookie = await session(owner.token);
    const lateCookie = await session(late.token);
    const response = await thread(ownerCookie);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(visibleNumbers(html)).toEqual([104, 105]);
    expect(html).toContain("Showing the latest 2 visible messages.");
    expect(html).toContain("Browse older messages");
    const latest = await env.OPERATOR.get(env.OPERATOR.idFromName("operator")).browserLatest(owner.token, conv.id) as Result<any>;
    expect(latest.ok).toBe(true);
    if (!latest.ok) throw new Error("Latest window unavailable");
    expect(new TextEncoder().encode(JSON.stringify(latest.value)).length).toBeLessThanOrEqual(65536);
    expect(latest.value.items.map((item: any) => item.convSeq)).toEqual([104, 105]);
    const history = async (cookie: string) => {
      let path: string | null = `/c/${conv.id}?history=1`;
      const numbers: number[] = [];
      for (let count = 0; path && count < 60; count++) {
        const response = await thread(cookie, path);
        expect(response.status).toBe(200);
        const html = await response.text();
        numbers.push(...visibleNumbers(html));
        expect(html).toContain("Latest messages");
        path = /href="([^"]+)"[^>]*>Newer messages<\/a>/.exec(html)?.[1].replaceAll("&amp;", "&") ?? null;
      }
      expect(path).toBeNull();
      return numbers;
    };
    expect(await history(ownerCookie)).toEqual(Array.from({ length: 105 }, (_, i) => i + 1));
    const lateResponse = await thread(lateCookie);
    expect(visibleNumbers(await lateResponse.text())).toEqual([104, 105]);
    expect(await history(lateCookie)).toEqual(Array.from({ length: 20 }, (_, i) => i + 86));
    const firstHistory = await (await thread(lateCookie, `/c/${conv.id}?history=1`)).text();
    const continuation = /href="([^"]+)"[^>]*>Newer messages<\/a>/.exec(firstHistory)![1].replaceAll("&amp;", "&");
    const invalid = await thread(lateCookie, continuation.replace(/messagesCursor=[^&]+/, "messagesCursor=cp1.invalid"));
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain("Start again");
    await api(owner.token, "remove_member", { conversation: conv.id, actor: late.id });
    const withdrawn = await thread(lateCookie, continuation);
    expect(withdrawn.status).toBe(404);
    expect(visibleNumbers(await withdrawn.text())).toEqual([]);
    const denied = await thread(await session(outsider.token));
    expect(denied.status).toBe(404);
    expect(visibleNumbers(await denied.text())).toEqual([]);
  });
});

describe("cayapa.dev public site", () => {
  it("serves the home page read-only, with same-origin scripts only and no inline code", async () => {
    const home = await worker.fetch(new Request("https://cayapa.dev/"));
    expect(home.status).toBe(200);
    const csp = home.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("form-action 'none'");
    const page = await home.text();
    expect(page).not.toMatch(/<script>|<script(?![^>]*\bsrc=)[^>]*>|\son[a-z]+=|\sstyle=/i);
    const script = await worker.fetch(new Request("https://cayapa.dev/lobby.js"));
    expect(script.status).toBe(200);
    expect((await worker.fetch(new Request("https://cayapa.dev/", { method: "POST" }))).status).toBe(405);
  });
});
