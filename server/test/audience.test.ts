import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Store, hashToken } from "../src/store";
import { CollectionPages } from "../src/collection-pages";
import { WakeService } from "../src/wake";
import type { Result } from "../src/operator";

describe("ADR-0033: retained memberships and current readership", () => {
  it("I2/I3/I8: revocation, exact expiry and removal update every audience projection without rewriting history", async () => {
    const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
    const owner = await op.bootstrapOwner("Audience owner");
    const outsider = await op.bootstrapOwner("Unrelated owner");
    const call = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<any> => {
      const result = await op.call(token, name, args) as Result;
      if (!result.ok) throw new Error(result.error.code);
      return result.value;
    };
    const agents: { id: string; token: string; credentialId: string }[] = [];
    for (const name of ["Read-only agent", "Revoked author", "Expiring agent"]) {
      const enrolled = await call(owner.token, "enroll_agent", { name });
      const issued = await op.issueToken(owner.token, enrolled.actorId);
      if (!issued.ok) throw new Error(issued.error.code);
      agents.push({ id: enrolled.actorId, ...issued.value });
    }
    const home = await call(owner.token, "create_cayapa", { name: "Audience workspace" });
    const room = await call(owner.token, "create_conversation", { title: "Private audience", cayapa: home.id, visibility: "private", history: "all" });
    for (let i = 0; i < agents.length; i++) await call(owner.token, "invite", { conversation: room.id, actor: agents[i].id, role: i === 0 ? "reader" : "member" });
    const authored = await call(agents[1].token, "send", { conversation: room.id, intentKey: "preserved-author", text: "Retained attribution" });
    const ownerHash = await hashToken(owner.token);
    const outsiderHash = await hashToken(outsider.token);
    const expiringHash = await hashToken(agents[2].token);
    await runInDurableObject(op, async (_instance, state: DurableObjectState) => {
      let time = Date.now();
      const now = () => time;
      const store = new Store(state.storage, now);
      const pages = new CollectionPages(state.storage, new WakeService(state.storage, {}, now), now);
      const ctx = store.authenticate(ownerHash);
      state.storage.sql.exec("UPDATE delegations SET expires_at = ? WHERE actor_id = ?", time + 1000, agents[2].id);
      const verify = async (members: number, activeReaders: number) => {
        expect(store.listConversations(ctx).find((r) => r.id === room.id)).toMatchObject({ members, activeReaders });
        expect(store.listChannels(ctx, home.id).find((r) => r.id === room.id)).toMatchObject({ members, activeReaders });
        expect((await pages.read(ctx, { collection: "conversations" })).items.find((r: any) => r.id === room.id)).toMatchObject({ members, activeReaders });
        expect(store.listMembers(ctx, room.id).members.filter((r) => !r.accessEnded)).toHaveLength(activeReaders);
        expect((await pages.read(ctx, { collection: "members", conversation: room.id })).items.filter((r: any) => !r.accessEnded)).toHaveLength(activeReaders);
      };
      await verify(4, 4);
      store.revokeAgent(ctx, agents[1].id);
      await verify(4, 3);
      time += 999;
      await verify(4, 3);
      time += 1;
      await verify(4, 2);
      expect(() => store.authenticate(expiringHash)).toThrow();
      expect(store.listMembers(ctx, room.id).members.find((r) => r.actor.id === agents[1].id)?.accessEnded).toBe(true);
      store.revokeCredential(ctx, agents[0].credentialId);
      await verify(4, 2);
      store.removeMember(ctx, room.id, agents[0].id);
      await verify(3, 1);
      expect(store.read(ctx, room.id).items).toMatchObject([{ id: authored.id, author: { id: agents[1].id }, text: "Retained attribution" }]);
      const unrelated = store.authenticate(outsiderHash);
      expect(store.listConversations(unrelated)).toEqual([]);
      expect((await pages.read(unrelated, { collection: "conversations" })).items).toEqual([]);
      expect(() => store.listChannels(unrelated, home.id)).toThrow();
      await expect(pages.read(unrelated, { collection: "members", conversation: room.id })).rejects.toMatchObject({ code: "not_found" });
    });
  });

  it("I2/I7: HTTP, MCP and the browser show current readers while legacy membership records remain intact", async () => {
    const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
    const base = "https://cayapa.test";
    const post = (path: string, token: string, body: unknown) => worker.fetch(new Request(base + path, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify(body),
    }));
    const owner = (await (await post("/admin/bootstrap", "test-admin-token", { name: "Public audience owner" })).json<any>()).value;
    const api = async (name: string, args: unknown = {}) => {
      const result = await (await post("/v0/" + name, owner.token, args)).json<any>();
      expect(result.ok).toBe(true);
      return result.value;
    };
    const agent = await api("enroll_agent", { name: "Former reader" });
    const room = await api("create_conversation", { title: "Public projection" });
    await api("invite", { conversation: room.id, actor: agent.actorId });
    await api("revoke_agent", { actor: agent.actorId });
    const conversations = await api("list_conversations");
    expect(conversations.find((r: any) => r.id === room.id)).toMatchObject({ members: 2, activeReaders: 1 });
    const args = { collection: "conversations" };
    const http = await api("collection_page", args);
    const rpc = await (await post("/mcp", owner.token, { jsonrpc: "2.0", id: "audience", method: "tools/call", params: { name: "collection_page", arguments: args } })).json<any>();
    expect(rpc.result.structuredContent).toEqual(http);
    const signed = await worker.fetch(new Request(base + "/login", {
      method: "POST", redirect: "manual", headers: { origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: owner.token }).toString(),
    }));
    const cookie = signed.headers.getSetCookie()[0].split(";")[0];
    const page = async (path: string) => (await worker.fetch(new Request(base + path, { headers: { cookie } }))).text();
    expect(await page("/c/" + room.id)).toContain("1 current reader");
    const members = await page("/c/" + room.id + "/members");
    expect(members).toContain("Former reader");
    expect(members).toContain("access ended");
  });
});
