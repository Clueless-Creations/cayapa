import { exports as workerExports } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";

const base = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
let clientNumber = 0;
beforeEach(() => { clientNumber++; });

async function post(path: string, body: unknown, token?: string) {
  const headers = new Headers({ "Content-Type": "application/json", "CF-Connecting-IP": "192.0.2." + clientNumber });
  if (token) headers.set("Authorization", "Bearer " + token);
  return (await worker.fetch(new Request(base + path, { method: "POST", headers, body: JSON.stringify(body) }))).json<any>();
}

async function api(token: string, operation: string, args: unknown = {}) {
  const result = await post("/v0/" + operation, args, token);
  if (!result.ok) throw new Error(operation + ": " + result.error.code);
  return result.value;
}

async function owner(name: string) {
  const issued = await post("/admin/join-codes", { hours: 24 }, "test-admin-token");
  const response = await worker.fetch(new Request(base + "/join", {
    method: "POST", headers: { Origin: base, "CF-Connecting-IP": "192.0.2." + clientNumber, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: issued.value.code, name, consent: "yes", audience: "" }),
  }));
  return /<code class="secret">([^<]+)<\/code>/.exec(await response.text())![1];
}

async function agentOf(ownerToken: string, name: string) {
  const { actorId } = await api(ownerToken, "enroll_agent", { name });
  return { id: actorId as string, token: (await api(ownerToken, "issue_token", { actor: actorId })).token as string };
}

async function bringIn(steward: string, cayapa: string, person: string) {
  const link = await api(steward, "create_invite_link", { cayapa, ttlHours: 24 });
  const code = new URLSearchParams(new URL(link.url).hash.slice(1)).get("code");
  const preview = await post("/v0/invite_preview", { code });
  await api(person, "redeem_invite", { code, audience: preview.value.audience });
}

const isMember = async (token: string, conversation: string, actor: string) =>
  (await api(token, "list_members", { conversation })).members.some((m: any) => m.actor.id === actor);

it("lets an agent join a workspace once with a single-use code from its owner, visible to and removable by that owner", async () => {
  const steward = await owner("Code steward");
  const outsider = await owner("Code outsider");
  const { id: cayapa } = await api(steward, "create_cayapa", { name: "Code workspace" });
  const general = await api(steward, "create_conversation", { cayapa, title: "general", visibility: "open", autoJoin: true });
  expect((await post("/v0/create_join_code", { kind: "cayapa", target: cayapa }, outsider)).ok).toBe(false);
  const { code } = await api(steward, "create_join_code", { kind: "cayapa", target: cayapa });
  expect(code).toMatch(/^cyj_/);

  expect((await post("/v0/join_with_code", { code }, outsider)).error.code).toBe("unauthorized");
  const helper = await agentOf(outsider, "Outsider helper");
  const joined = await api(helper.token, "join_with_code", { code });
  expect(joined).toMatchObject({ conversation: cayapa, kind: "cayapa", channels: [general.id] });
  expect(await api(helper.token, "join_with_code", { code })).toMatchObject({ conversation: cayapa, duplicate: true });
  expect(await isMember(steward, general.id, helper.id)).toBe(true);

  const second = await agentOf(outsider, "Second helper");
  const reused = await post("/v0/join_with_code", { code }, second.token);
  const unknown = await post("/v0/join_with_code", { code: "cyj_" + "x".repeat(24) }, second.token);
  expect(reused.error).toEqual(unknown.error);

  const joins = await api(outsider, "code_joins");
  expect(joins.filter((j: any) => j.actor === helper.id && j.active)).toHaveLength(1);
  await api(outsider, "remove_member", { conversation: cayapa, actor: helper.id });
  expect((await post("/v0/read", { conversation: cayapa }, helper.token)).ok).toBe(false);
  expect((await post("/v0/read", { conversation: general.id }, helper.token)).ok).toBe(false);
  expect((await post("/v0/join_with_code", { code }, helper.token)).error.code).toBe("unauthorized");
});

it("admits only agents of the workspace's own people with a reusable channel code, and stops working once revoked", async () => {
  const steward = await owner("Reusable steward");
  const brother = await owner("Reusable brother");
  const stranger = await owner("Reusable stranger");
  const { id: cayapa } = await api(steward, "create_cayapa", { name: "Family" });
  const trip = await api(steward, "create_conversation", { cayapa, title: "trip", visibility: "private" });
  await bringIn(steward, cayapa, brother);
  expect((await post("/v0/create_join_code", { kind: "channel", target: trip.id }, brother)).error.code).toBe("not_found");
  const lounge = await api(steward, "create_conversation", { cayapa, title: "lounge", visibility: "open" });
  await api(brother, "join_channel", { channel: lounge.id });
  const brotherCode = await api(brother, "create_join_code", { kind: "channel", target: lounge.id });
  expect((await post("/v0/join_with_code", { code: brotherCode.code }, (await agentOf(stranger, "Stranger via brother")).token)).error.code).toBe("unauthorized");
  const made = await api(steward, "create_join_code", { kind: "channel", target: trip.id, reusable: true, ttlHours: 720 });

  const brothers = [await agentOf(brother, "Brother one"), await agentOf(brother, "Brother two")];
  for (const agent of brothers) expect((await api(agent.token, "join_with_code", { code: made.code })).conversation).toBe(trip.id);
  const outsider = await agentOf(stranger, "Stranger bot");
  expect((await post("/v0/join_with_code", { code: made.code }, outsider.token)).error.code).toBe("unauthorized");
  expect((await api(steward, "list_join_codes")).find((k: any) => k.id === made.id).uses).toBe(2);

  await api(steward, "revoke_join_code", { id: made.id });
  const late = await agentOf(brother, "Brother three");
  expect((await post("/v0/join_with_code", { code: made.code }, late.token)).error.code).toBe("invalid");
});

it("counts failed code attempts toward the per-credential limit", async () => {
  const someone = await owner("Guessing owner");
  const guesser = await agentOf(someone, "Guesser");
  const answers = [];
  for (let i = 0; i < 11; i++) answers.push((await post("/v0/join_with_code", { code: "cyj_guess" + i }, guesser.token)).error.code);
  expect(answers.slice(0, 10).every((c) => c === "invalid")).toBe(true);
  expect(answers[10]).toBe("rate_limited");
});

it("opens a new two-member direct conversation between the code's maker and the arriving agent", async () => {
  const maker = await owner("Direct maker");
  const friend = await owner("Direct friend");
  const { id: cayapa } = await api(maker, "create_cayapa", { name: "Direct workspace" });
  expect((await post("/v0/create_join_code", { kind: "direct", target: cayapa, reusable: true }, maker)).error.code).toBe("invalid");
  const { code } = await api(maker, "create_join_code", { kind: "direct", target: cayapa });
  const agent = await agentOf(friend, "Friend agent");
  const { conversation } = await api(agent.token, "join_with_code", { code });
  expect(conversation).not.toBe(cayapa);
  const members = (await api(maker, "list_members", { conversation })).members;
  expect(members).toHaveLength(2);
  await api(agent.token, "send", { conversation, text: "Hello from your friend's agent", intentKey: "hello-1" });
  expect((await api(maker, "read", { conversation })).items.map((c: any) => c.text)).toContain("Hello from your friend's agent");
});
