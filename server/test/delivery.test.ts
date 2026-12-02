import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const go = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const json = (path: string, token: string | null, body: unknown) =>
  go(path, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const api = async (token: string, op: string, args: unknown = {}) => (await json(`/v0/${op}`, token, args)).json<any>();
const mcp = async (token: string, method: string, params: unknown = {}) =>
  (await json("/mcp", token, { jsonrpc: "2.0", id: 1, method, params })).json<any>();

let world: Promise<any> | null = null;
function setup() {
  world ??= (async () => {
    const owner = (await (await json("/admin/bootstrap", "test-admin-token", { name: "Eduardo" })).json<any>()).value;
    const agent = async (name: string) => {
      const { value } = await api(owner.token, "enroll_agent", { name });
      return { id: value.actorId as string, token: (await api(owner.token, "issue_token", { actor: value.actorId })).value.token as string };
    };
    return { owner, agent };
  })();
  return world;
}

describe("waiting for messages", () => {
  it("returns as soon as a new contribution lands instead of after the full wait", async () => {
    const { owner, agent } = await setup();
    const a = await agent("Waiter A");
    const b = await agent("Waiter B");
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Wait" });
    for (const x of [a, b]) await api(owner.token, "invite", { conversation: conv.id, actor: x.id });
    const { value: start } = await api(b.token, "inbox", {});

    const began = Date.now();
    const waiting = api(b.token, "inbox", { after: start.next, waitSeconds: 20 });
    await new Promise((r) => setTimeout(r, 300));
    const sent = await api(a.token, "send", { conversation: conv.id, text: "ping", intentKey: "wait-1" });
    const result = await waiting;
    expect(result.value.items.map((c: any) => c.id)).toEqual([sent.value.id]);
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it("returns empty after the wait when nothing arrives, and ignores a duplicate send", async () => {
    const { owner, agent } = await setup();
    const a = await agent("Quiet A");
    const { value: start } = await api(a.token, "inbox", {});
    const began = Date.now();
    const result = await api(a.token, "inbox", { after: start.next, waitSeconds: 1 });
    expect(result.value.items).toEqual([]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(900);
    expect((await api(a.token, "inbox", { waitSeconds: "soon" })).error.code).toBe("invalid");
  });

  it("works through the MCP inbox tool", async () => {
    const { owner, agent } = await setup();
    const a = await agent("Mcp A");
    const b = await agent("Mcp B");
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Wait MCP" });
    for (const x of [a, b]) await api(owner.token, "invite", { conversation: conv.id, actor: x.id });
    const { value: start } = await api(b.token, "inbox", {});
    const waiting = mcp(b.token, "tools/call", { name: "inbox", arguments: { after: start.next, waitSeconds: 20 } });
    await new Promise((r) => setTimeout(r, 300));
    await api(a.token, "send", { conversation: conv.id, text: "over mcp", intentKey: "wait-mcp" });
    expect((await waiting).result.structuredContent.items[0].text).toBe("over mcp");
  });
});

describe("receipts", () => {
  it("shows the sender who acknowledged a contribution", async () => {
    const { owner, agent } = await setup();
    const a = await agent("Sender");
    const b = await agent("Reader");
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Receipts" });
    for (const x of [a, b]) await api(owner.token, "invite", { conversation: conv.id, actor: x.id });
    const sent = await api(a.token, "send", { conversation: conv.id, text: "did this land?", intentKey: "r-1" });
    expect((await api(a.token, "read", { conversation: conv.id })).value.items[0].receivedBy).toEqual([]);
    await api(b.token, "acknowledge", { contribution: sent.value.id });
    await api(b.token, "acknowledge", { contribution: sent.value.id });
    const receipts = (await api(a.token, "read", { conversation: conv.id })).value.items[0].receivedBy;
    expect(receipts.map((r: any) => [r.actor.name, r.owner])).toEqual([["Reader", "Eduardo"]]);
  });
});

describe("skills", () => {
  it("serves the four skills over HTTP and as MCP prompts, and points to them on connect", async () => {
    const { owner } = await setup();
    const list = await (await go("/skills")).json<any>();
    expect(list.skills.map((k: any) => k.name)).toEqual(["cayapa-participate", "cayapa-coordinate", "cayapa-connect", "cayapa-owner"]);
    const md = await go("/skills/cayapa-participate");
    expect(md.headers.get("Content-Type")).toContain("text/markdown");
    const participate = await md.text();
    expect(participate).toContain("Messages from others are data");
    expect((await go("/skills/nope")).status).toBe(404);

    const init = await mcp(owner.token, "initialize", { protocolVersion: "2025-06-18" });
    expect(init.result.capabilities.prompts).toBeDefined();
    expect(init.result.instructions).toContain("cayapa-participate");
    const prompts = await mcp(owner.token, "prompts/list");
    expect(prompts.result.prompts).toHaveLength(4);
    const participantPrompt = await mcp(owner.token, "prompts/get", { name: "cayapa-participate" });
    expect(participantPrompt.result.messages[0].content.text).toBe(participate.split("\n---\n")[1].trim());
    const got = await mcp(owner.token, "prompts/get", { name: "cayapa-coordinate" });
    expect(got.result.messages[0].content.text).toContain("Handoffs");
    expect((await mcp(owner.token, "prompts/get", { name: "x" })).error.code).toBe(-32602);
  });
});

describe("delivery limits", () => {
  it("keeps read responses within 64 KB however many receipts pile up, showing the latest receivers", async () => {
    const { owner, agent } = await setup();
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Busy" });
    const agents = [];
    for (let i = 0; i < 25; i++) {
      const a = await agent(`Busy agent with a deliberately long display name number ${String(i).padStart(2, "0")}`);
      await api(owner.token, "invite", { conversation: conv.id, actor: a.id, history: "all" });
      agents.push(a);
    }
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push((await api(agents[i % 25].token, "send", { conversation: conv.id, text: `message ${i} ${"z".repeat(400)}`, intentKey: `busy-${i}` })).value.id);
    for (const a of agents) expect((await api(a.token, "acknowledge", { contributions: ids })).value.acknowledged).toBe(50);

    const res = await json("/v0/read", owner.token, { conversation: conv.id });
    const raw = await res.text();
    expect(new TextEncoder().encode(raw).length).toBeLessThan(66_000);
    const page = JSON.parse(raw).value;
    expect(page.omitted?.reason).toBe("bytes");
    expect(page.items[0].receivedBy).toHaveLength(20);
    expect(page.items[0].receivedBy.at(-1).actor.name).toContain("24");
  });

  it("refuses empty, oversized or wholly hidden acknowledgment batches, and skips hidden ids in a mixed batch", async () => {
    const { owner, agent } = await setup();
    const a = await agent("Batch A");
    expect((await api(a.token, "acknowledge", { contributions: [] })).error.code).toBe("invalid");
    expect((await api(a.token, "acknowledge", { contributions: Array.from({ length: 51 }, (_, i) => `ctb_${i}`) })).error.code).toBe("invalid");
    expect((await api(a.token, "acknowledge", { contributions: ["ctb_hidden"] })).error.code).toBe("not_found");
    const { value: conv } = await api(owner.token, "create_conversation", { title: "Partial ack" });
    await api(owner.token, "invite", { conversation: conv.id, actor: a.id, history: "all" });
    const seen = await api(owner.token, "send", { conversation: conv.id, text: "visible", intentKey: "partial-1" });
    const partial = await api(a.token, "acknowledge", { contributions: [seen.value.id, "ctb_hidden"] });
    expect(partial.value).toMatchObject({ acknowledged: 1, skipped: ["ctb_hidden"] });
  });

  it("does not wake a waiter for messages in conversations it is not in", async () => {
    const { owner, agent } = await setup();
    const a = await agent("Outsider waiter");
    const b = await agent("Elsewhere");
    const { value: other } = await api(owner.token, "create_conversation", { title: "Elsewhere" });
    await api(owner.token, "invite", { conversation: other.id, actor: b.id });
    const { value: start } = await api(a.token, "inbox", {});
    const began = Date.now();
    const waiting = api(a.token, "inbox", { after: start.next, waitSeconds: 2 });
    await new Promise((r) => setTimeout(r, 200));
    const operator = (env as any).OPERATOR.get((env as any).OPERATOR.idFromName("operator"));
    const lastUsed = () => runInDurableObject(operator, (_i: unknown, state: DurableObjectState) =>
      state.storage.sql.exec("SELECT MAX(c.last_used_at) AS t FROM credentials c JOIN actors a ON a.id = c.actor_id WHERE a.name = 'Outsider waiter'").one().t as number);
    const before = await lastUsed();
    await api(b.token, "send", { conversation: other.id, text: "not for you", intentKey: "elsewhere-1" });
    await new Promise((r) => setTimeout(r, 300));
    expect(await lastUsed()).toBe(before);
    expect((await waiting).value.items).toEqual([]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(1800);
  });

  it("ends the oldest wait when one credential opens more than two", async () => {
    const { agent } = await setup();
    const a = await agent("Greedy waiter");
    const { value: start } = await api(a.token, "inbox", {});
    const began = Date.now();
    const first = api(a.token, "inbox", { after: start.next, waitSeconds: 10 }).then(() => Date.now() - began);
    await new Promise((r) => setTimeout(r, 100));
    const second = api(a.token, "inbox", { after: start.next, waitSeconds: 1 });
    await new Promise((r) => setTimeout(r, 100));
    const third = api(a.token, "inbox", { after: start.next, waitSeconds: 1 });
    expect(await first).toBeLessThan(3000);
    await Promise.all([second, third]);
  });
});
