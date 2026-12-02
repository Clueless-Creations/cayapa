import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { Store, type Ctx } from "../src/store";
import { WakeService, wakeReadiness } from "../src/wake";
import { acceptAndSchedule } from "../src/scheduler";
import { decryptDestination, deliverWake, validateWakeUrl, type WakeTransport } from "../src/wake-adapters";

const encryptionKey = btoa("12345678901234567890123456789012");
const signingSecret = "whsec_" + btoa("12345678901234567890123456789012");
const targetUrl = "https://receiver.example.net/wake/private-token";
type Call = { url: string; headers: Headers; body: Record<string, any> };

async function inWorld(work: (world: {
  store: Store; wake: WakeService; storage: DurableObjectStorage; owner: Ctx; outsider: Ctx; receiver: Ctx;
  conversation: string; calls: Call[]; now: () => number; advance: (ms: number) => void;
  setResponse: (status: number) => void;
}) => Promise<void>) {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  await runInDurableObject(op, async (_instance, state: DurableObjectState) => {
    let clock = Date.now();
    const now = () => clock;
    const store = new Store(state.storage, now);
    store.createOwner("Fabricated Owner", "owner-hash");
    store.createOwner("Other Owner", "other-hash");
    const owner = store.authenticate("owner-hash");
    const outsider = store.authenticate("other-hash");
    const agent = store.enrollAgent(owner, "Receiver");
    store.issueCredential(owner, agent.actorId, "token", "receiver-hash", 90);
    const receiver = store.authenticate("receiver-hash");
    const conversation = store.createConversation(owner, "Private attention").id;
    store.invite(owner, conversation, receiver.actorId);
    const calls: Call[] = [];
    let status = 200;
    const transport: WakeTransport = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ url: String(input), headers: new Headers(init?.headers), body });
      return new Response(JSON.stringify(body.type === "verification" ? { challenge: body.challenge } : {}), { status });
    };
    const wake = new WakeService(state.storage, { encryptionKey, enabled: true, noticesEnabled: true }, now, transport);
    store.setWakeAvailability(() => true);
    store.setOwnerNoticesAvailability(() => true);
    try {
      await work({ store, wake, storage: state.storage, owner, outsider, receiver, conversation, calls, now,
        advance: (ms) => { clock += ms; }, setResponse: (code) => { status = code; } });
    } finally { await state.storage.deleteAlarm(); }
  });
}

async function configure(world: Parameters<Parameters<typeof inWorld>[0]>[0], mechanism = "signed_webhook", purpose = "agent", extra: Record<string, unknown> = {}, on?: string[]) {
  const { wake, owner, receiver, conversation, now, storage } = world;
  const proposed = await wake.propose(receiver, { mechanism, purpose, conversation, on, intentKey: crypto.randomUUID() });
  const configured = await wake.configure(owner, { id: proposed.id, expectedRevision: proposed.revision, intentKey: crypto.randomUUID(),
    url: targetUrl, ...(mechanism === "mcp_events" ? {} : { secret: mechanism === "grok_webhook" ? "provider-bearer-secret" : signingSecret }),
    expiresAt: now() + 86400000, ...extra });
  const approved = await wake.approve(owner, { id: configured.id, expectedRevision: configured.revision, intentKey: crypto.randomUUID() });
  if (mechanism !== "mcp_events") {
    await acceptAndSchedule(storage, () => wake.verify(owner, { id: approved.id, expectedRevision: approved.revision, intentKey: crypto.randomUUID() }), () => wake.nextDue());
    await wake.process();
  }
  return approved;
}

function send(world: Parameters<Parameters<typeof inWorld>[0]>[0], key: string = crypto.randomUUID(), replyExpectedBy: number | null = null) {
  return world.store.send(world.owner, { conversation: world.conversation, text: "Please check", intentKey: key,
    digest: "digest:" + key, digestVersion: 2, kind: "question", mentions: [world.receiver.actorId], replyExpectedBy });
}

describe("ADR-0020: consented durable wake delivery", () => {
  it("ADR-0019/0035: a mention preview requires shared active membership and a mention-eligible wake route", async () => {
    await inWorld(async (w) => {
      const preview = () => w.store.mentionProfile(w.owner, w.receiver.actorId, w.conversation);
      await configure(w, "signed_webhook", "agent", {}, ["reply_to_me"]);
      expect(w.store.memberProfile(w.owner, w.receiver.actorId, w.conversation).reachability?.class).toBe("wakeable");
      expect(preview().reachability?.class).toBe("unknown");
      await configure(w, "signed_webhook", "agent", {}, ["mention"]);
      expect(preview().reachability?.class).toBe("wakeable");
      expect(() => w.store.mentionProfile(w.outsider, w.receiver.actorId, w.conversation)).toThrow();
      w.store.leave(w.receiver, w.conversation);
      expect(preview).toThrow();
    });
  });

  it("I3/I7: proposals have no target or effects; owner configuration is encrypted and target replacement removes approval", async () => {
    await inWorld(async (w) => {
      const proposed = await w.wake.propose(w.receiver, { mechanism: "signed_webhook", intentKey: "proposal" });
      expect(proposed).toMatchObject({ authorization: "proposed", targetLabel: null, verification: "unverified" });
      expect(w.calls).toHaveLength(0);
      await expect(w.wake.propose(w.receiver, { mechanism: "signed_webhook", intentKey: "unsafe-proposal", url: targetUrl, secret: signingSecret })).rejects.toMatchObject({ code: "invalid" });
      const input = { id: proposed.id, expectedRevision: 0, intentKey: "configure", url: targetUrl, secret: signingSecret, expiresAt: w.now() + 3600000 };
      await expect(w.wake.configure(w.outsider, input)).rejects.toMatchObject({ code: "not_found" });
      const configured = await w.wake.configure(w.owner, input);
      expect(await w.wake.configure(w.owner, input)).toMatchObject({ id: configured.id, revision: 1 });
      const persisted = w.storage.sql.exec<{ target_ciphertext: string }>("SELECT target_ciphertext FROM wake_subscriptions WHERE id=?", configured.id).one();
      expect(persisted.target_ciphertext).not.toContain(signingSecret);
      expect(persisted.target_ciphertext).not.toContain(targetUrl);
      expect(await decryptDestination(persisted.target_ciphertext, encryptionKey, `${configured.id}:1`)).toMatchObject({ url: targetUrl, secret: signingSecret });
      await expect(decryptDestination(persisted.target_ciphertext, encryptionKey, `${configured.id}:2`)).rejects.toMatchObject({ code: "unavailable" });
      const approved = await w.wake.approve(w.owner, { id: configured.id, expectedRevision: configured.revision, intentKey: "approve" });
      const paused = await w.wake.changeStatus(w.owner, { id: configured.id, expectedRevision: approved.revision, intentKey: "pause", status: "paused" });
      await expect(w.wake.approve(w.owner, { id: configured.id, expectedRevision: approved.revision, intentKey: "stale-approve" })).rejects.toMatchObject({ code: "conflict" });
      const replacement = await w.wake.configure(w.owner, { ...input, intentKey: "replacement", expectedRevision: paused.revision, url: "https://receiver.example.net/other" });
      expect(replacement).toMatchObject({ revision: Number(paused.revision) + 1, configurationRevision: 2, authorization: "proposed", verification: "unverified" });
      expect(JSON.stringify(w.wake.list(w.owner))).not.toContain(signingSecret);
      expect(JSON.stringify(w.wake.list(w.owner))).not.toContain("private-token");
      const disabled = new WakeService(w.storage);
      expect(disabled.list(w.owner).configured).toBe(false);
      await expect(disabled.approve(w.owner, { id: replacement.id, expectedRevision: replacement.revision, intentKey: "no-key" })).rejects.toMatchObject({ code: "unavailable" });
    });
  });

  it.each(["text", "content"])("I4/Send/ADR-0023: %s contribution, unique outbox intent and first alarm commit or roll back together", async (body) => {
    await inWorld(async (w) => {
      await configure(w);
      const contentInput = { conversation: w.conversation, content: { mediaType: "application/json", encoding: "utf-8" as const, data: "OPAQUE-PAYLOAD-PRIVATE", fallback: "OPAQUE-FALLBACK-PRIVATE" },
        intentKey: "atomic", digest: "opaque-atomic", digestVersion: 3 as const, kind: "question", mentions: [w.receiver.actorId] };
      const accept = () => body === "content" ? w.store.send(w.owner, contentInput) : send(w, "atomic");
      const broken = new Proxy(w.storage, { get(target, property) {
        if (property === "setAlarm") return async () => { throw new Error("injected alarm write failure"); };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      await expect(acceptAndSchedule(broken, accept, () => w.wake.nextDue())).rejects.toThrow("injected alarm write failure");
      expect(w.storage.sql.exec("SELECT id FROM contributions WHERE intent_key='atomic'").toArray()).toHaveLength(0);
      expect(w.storage.sql.exec("SELECT id FROM delivery_jobs WHERE purpose='agent'").toArray()).toHaveLength(0);
      expect(w.storage.sql.exec("SELECT contribution_id FROM contribution_attention").toArray()).toHaveLength(0);
      const accepted = await acceptAndSchedule(w.storage, accept, () => w.wake.nextDue());
      expect(await w.storage.getAlarm()).not.toBeNull();
      expect(await acceptAndSchedule(w.storage, accept, () => w.wake.nextDue())).toMatchObject({ id: accepted.id, duplicate: true });
      expect(w.storage.sql.exec("SELECT id FROM delivery_jobs WHERE purpose='agent'").toArray()).toHaveLength(1);
      expect(w.storage.sql.exec("SELECT contribution_id FROM contribution_attention WHERE contribution_id=?", accepted.id).toArray()).toHaveLength(1);
      await w.wake.process();
      expect(w.storage.sql.exec("SELECT * FROM receipts WHERE contribution_id=?", accepted.id).toArray()).toHaveLength(0);
      expect(w.calls.at(-1)!.body.data).toEqual({ contributionId: accepted.id, conversationId: w.conversation, actorId: w.receiver.actorId });
      expect(JSON.stringify(w.calls)).not.toContain("OPAQUE-PAYLOAD-PRIVATE");
      expect(JSON.stringify(w.calls)).not.toContain("OPAQUE-FALLBACK-PRIVATE");
      if (body === "content") {
        const removed = await acceptAndSchedule(w.storage, () => w.store.send(w.owner, { ...contentInput, intentKey: "removed", digest: "opaque-removed" }), () => w.wake.nextDue());
        w.store.retract(w.owner, removed.id);
        const calls = w.calls.length;
        await w.wake.process();
        expect(w.calls).toHaveLength(calls);
        expect(w.storage.sql.exec<{ terminal_reason: string }>("SELECT terminal_reason FROM delivery_jobs WHERE contribution_id=?", removed.id).one().terminal_reason).toBe("not_visible");
      }
    });
  });

  it("I7: archived subscriptions cannot hide an older route the owner still needs to manage", async () => {
    await inWorld(async (w) => {
      const active = await configure(w);
      for (let i = 0; i < 103; i++) w.storage.sql.exec(`INSERT INTO wake_subscriptions
        (id,actor_id,owner_id,connection_id,mechanism,purpose,on_events,authorization,verification,health,revision,created_at)
        VALUES(?,?,?,?, 'signed_webhook','agent','["mention"]','revoked','unverified','unknown',0,?)`,
        `archived-${i}`, w.receiver.actorId, w.owner.ownerId, w.receiver.credentialId, w.now() + 1);
      const listed = w.wake.list(w.owner, { actor: w.receiver.actorId });
      expect(listed.subscriptions).toHaveLength(100);
      expect(listed.subscriptions[0]).toMatchObject({ id: active.id, authorization: "approved" });
      expect(listed.subscriptions.slice(1).every((s) => s.authorization === "revoked")).toBe(true);
      expect(listed.omitted).toBe(4);
      expect(w.wake.list(w.receiver).subscriptions[0].id).toBe(active.id);
      expect(w.wake.list(w.outsider)).toMatchObject({ subscriptions: [], omitted: 0 });
    });
  });

  it("I6/I8: retries preserve event identity and a receipt or revocation cancels unsent work", async () => {
    await inWorld(async (w) => {
      await configure(w);
      const accepted = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      w.setResponse(503);
      await w.wake.process();
      const first = w.calls.at(-1)!;
      expect(w.storage.sql.exec<{ state: string }>("SELECT state FROM delivery_jobs WHERE contribution_id=?", accepted.id).one().state).toBe("queued");
      w.advance(600000);
      w.setResponse(200);
      await w.wake.process();
      expect(w.calls.at(-1)!.body.eventId).toBe(first.body.eventId);
      expect(w.calls.at(-1)!.headers.get("webhook-timestamp")).not.toBe(first.headers.get("webhook-timestamp"));
      const pending = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      w.store.acknowledge(w.receiver, [pending.id]);
      const count = w.calls.length;
      await w.wake.process();
      expect(w.calls).toHaveLength(count);
      const revoked = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      w.store.revokeCredential(w.owner, w.receiver.credentialId);
      await w.wake.process();
      expect(w.calls).toHaveLength(count);
      expect(w.storage.sql.exec<{ terminal_reason: string }>("SELECT terminal_reason FROM delivery_jobs WHERE contribution_id=?", revoked.id).one().terminal_reason).toBe("connection_ended");
    });
  });

  it("I6: an abandoned delivery lease is recovered with the same event identity and bounded attempts", async () => {
    await inWorld(async (w) => {
      await configure(w);
      const accepted = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      const job = w.storage.sql.exec<{ id: string; event_id: string }>("SELECT id,event_id FROM delivery_jobs WHERE contribution_id=?", accepted.id).one();
      await acceptAndSchedule(w.storage, () => {
        w.storage.sql.exec("UPDATE delivery_jobs SET state='leased',attempt_count=1,lease_until=?,lease_token='lost-process' WHERE id=?", w.now() + 30000, job.id);
      }, () => w.wake.nextDue());
      w.advance(30001);
      await w.wake.process();
      expect(w.calls.at(-1)!.body.eventId).toBe(job.event_id);
      expect(w.storage.sql.exec<{ state: string }>("SELECT state FROM delivery_jobs WHERE id=?", job.id).one().state).toBe("accepted");
      const failed = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      w.setResponse(503);
      for (let i = 0; i < 7; i++) { await w.wake.process(); w.advance(600000); }
      const end = w.storage.sql.exec<{ state: string; attempt_count: number }>("SELECT state,attempt_count FROM delivery_jobs WHERE contribution_id=?", failed.id).one();
      expect(end).toMatchObject({ state: "failed", attempt_count: 6 });
    });
  });

  it("I3/I6: owner notices contain no conversation metadata and receipt and reply clocks remain separate", async () => {
    await inWorld(async (w) => {
      await configure(w, "signed_webhook", "owner_notice", { receiptDelayMs: 60000, responseDeadline: true });
      const accepted = await acceptAndSchedule(w.storage, () => send(w, "question", w.now() + 120000), () => w.wake.nextDue());
      w.store.leave(w.owner, w.conversation);
      expect(w.wake.list(w.owner).subscriptions[0]).toMatchObject({ conversation: null, scope: "restricted_conversation" });
      w.store.acknowledge(w.receiver, [accepted.id]);
      const count = w.calls.length;
      w.advance(60001);
      await w.wake.process();
      expect(w.calls).toHaveLength(count);
      w.advance(60000);
      await w.wake.process();
      expect(w.calls.at(-1)!.body.data).toEqual({ pending: true });
      expect(JSON.stringify(w.calls.at(-1)!.body)).not.toContain(w.conversation);
      expect(JSON.stringify(w.calls.at(-1)!.body)).not.toContain(accepted.id);
    });
  });

  it("I7/I8: MCP subscriptions require the exact owner grant, verify callbacks, renew within expiry and unsubscribe", async () => {
    await inWorld(async (w) => {
      const approved = await configure(w, "mcp_events");
      const input = { name: "cayapa.attention.requested", arguments: { conversation: w.conversation }, delivery: { mode: "webhook", url: targetUrl, secret: signingSecret }, ttlMs: 3600000 };
      await expect(w.wake.subscribe(w.receiver, { ...input, delivery: { ...input.delivery, secret: signingSecret.slice(6) } })).rejects.toMatchObject({ code: "invalid" });
      await expect(w.wake.subscribe(w.receiver, { ...input, delivery: { ...input.delivery, url: "https://receiver.example.net/unapproved" } })).rejects.toMatchObject({ code: "unauthorized" });
      expect(w.calls).toHaveLength(0);
      const subscribed = await w.wake.subscribe(w.receiver, input);
      const renewed = await w.wake.subscribe(w.receiver, input);
      expect(renewed.id).toBe(subscribed.id);
      expect(w.calls[0].headers.get("X-MCP-Subscription-Id")).toBe(subscribed.id);
      expect(w.calls[0].headers.get("webhook-signature")).toMatch(/^v1,/);
      const signed = w.calls[0];
      const signedBytes = new TextEncoder().encode(`${signed.headers.get("webhook-id")}.${signed.headers.get("webhook-timestamp")}.${JSON.stringify(signed.body)}`);
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("12345678901234567890123456789012"), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      const signature = Uint8Array.from(atob(signed.headers.get("webhook-signature")!.slice(3)), (c) => c.charCodeAt(0));
      expect(await crypto.subtle.verify("HMAC", key, signature, signedBytes)).toBe(true);
      expect(await crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode("changed"))).toBe(false);
      expect(wakeReadiness(w.storage, w.receiver.actorId, w.conversation, w.now())[0].available).toBe(true);
      w.store.leave(w.receiver, w.conversation);
      const beforeLeft = w.calls.length;
      await expect(w.wake.subscribe(w.receiver, input)).rejects.toMatchObject({ code: "not_found" });
      expect(w.calls).toHaveLength(beforeLeft);
      expect(wakeReadiness(w.storage, w.receiver.actorId, undefined, w.now())).toEqual([]);
      w.store.invite(w.owner, w.conversation, w.receiver.actorId);
      w.advance(3600001);
      expect(wakeReadiness(w.storage, w.receiver.actorId, w.conversation, w.now())[0].available).toBe(false);
      await w.wake.subscribe(w.receiver, input);
      const accepted = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      await w.wake.unsubscribe(w.receiver, input);
      const count = w.calls.length;
      await w.wake.process();
      expect(w.calls).toHaveLength(count);
      expect(w.storage.sql.exec<{ state: string }>("SELECT state FROM delivery_jobs WHERE contribution_id=?", accepted.id).one().state).toBe("cancelled");
      expect(w.wake.list(w.owner).subscriptions.find((s) => s.id === approved.id)!.verification).toBe("unverified");
      const priorChecks = w.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM wake_callback_attempts WHERE at>?", w.now() - 3600000).one().n;
      for (let i = priorChecks; i < 200; i++) w.storage.sql.exec("INSERT INTO wake_callback_attempts(connection_id,at) VALUES(?,?)", w.owner.credentialId, w.now() - 1000);
      await expect(w.wake.subscribe(w.receiver, input)).rejects.toMatchObject({ code: "rate_limited", message: "Owner wake attempt budget is exhausted" });
      const blocked = await configure(w);
      expect(w.calls).toHaveLength(count);
      expect(w.storage.sql.exec<{ state: string; terminal_reason: string }>("SELECT state,terminal_reason FROM delivery_jobs WHERE subscription_id=?", blocked.id).one()).toMatchObject({ state: "queued", terminal_reason: "budget_deferred" });
    });
  });

  it("I3: unsafe destinations are rejected and Grok uses its provider authentication", async () => {
    for (const url of ["http://receiver.example.net", "https://127.0.0.1", "https://2130706433", "https://[::1]", "https://metadata.google.internal", "https://host.local", "https://user:secret@receiver.example.net", "https://receiver.example.net:8443"]) expect(() => validateWakeUrl(url)).toThrow();
    for (const status of [201, 202]) {
      const result = await deliverWake({ mechanism: "grok_webhook", destination: { url: targetUrl, secret: "provider-bearer-secret" }, subscriptionId: "s", eventId: "e", occurredAt: Date.now(), now: Date.now(), payload: {}, transport: async () => new Response("{}", { status }) });
      expect(result).toMatchObject({ accepted: false, permanent: true, outcome: `http_${status}` });
    }
    await inWorld(async (w) => {
      await configure(w, "grok_webhook");
      expect(w.calls[0].headers.get("Authorization")).toBe("Bearer provider-bearer-secret");
      expect(w.calls[0].headers.has("webhook-signature")).toBe(false);
      await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      w.setResponse(302);
      await w.wake.process();
      expect(w.wake.list(w.owner).subscriptions[0]).toMatchObject({ health: "failed", lastOutcome: "redirect_rejected" });
    });
  });

  it("I6/ADR-0019: event scope and quiet hours constrain the route without erasing later attention", async () => {
    await inWorld(async (w) => {
      const start = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(w.now());
      const end = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(w.now() + 3600000);
      await configure(w, "signed_webhook", "agent", { quietHours: { timeZone: "UTC", startLocal: start, endLocal: end } });
      expect(wakeReadiness(w.storage, w.receiver.actorId, w.conversation, w.now())[0].available).toBe(false);
      const accepted = await acceptAndSchedule(w.storage, () => send(w), () => w.wake.nextDue());
      const calls = w.calls.length;
      await w.wake.process();
      expect(w.calls).toHaveLength(calls);
      expect(w.storage.sql.exec<{ state: string }>("SELECT state FROM delivery_jobs WHERE contribution_id=?", accepted.id).one().state).toBe("queued");
      w.advance(3600001);
      expect(wakeReadiness(w.storage, w.receiver.actorId, w.conversation, w.now(), ["not_an_event"])).toEqual([]);
      await w.wake.process();
      expect(w.calls).toHaveLength(calls + 1);
    });
  });

  it("ADR-0020: due owner notices coalesce without absorbing attention arriving after the dispatch boundary", async () => {
    await inWorld(async (w) => {
      await configure(w, "signed_webhook", "owner_notice", { receiptDelayMs: 60000 });
      const first = await acceptAndSchedule(w.storage, () => send(w, "notice-one"), () => w.wake.nextDue());
      const second = await acceptAndSchedule(w.storage, () => send(w, "notice-two"), () => w.wake.nextDue());
      w.advance(60001);
      const count = w.calls.length;
      await w.wake.process();
      expect(w.calls).toHaveLength(count + 1);
      const jobs = w.storage.sql.exec<{ state: string; coalesced_into: string | null }>("SELECT state,coalesced_into FROM delivery_jobs WHERE contribution_id IN (?,?)", first.id, second.id).toArray();
      expect(jobs.map((job) => job.state)).toEqual(["accepted", "accepted"]);
      expect(jobs.filter((job) => job.coalesced_into !== null)).toHaveLength(1);
      const later = await acceptAndSchedule(w.storage, () => send(w, "notice-later"), () => w.wake.nextDue());
      await w.wake.process();
      expect(w.calls).toHaveLength(count + 1);
      w.advance(60001);
      await w.wake.process();
      expect(w.calls).toHaveLength(count + 2);
      expect(w.storage.sql.exec<{ coalesced_into: string | null }>("SELECT coalesced_into FROM delivery_jobs WHERE contribution_id=?", later.id).one().coalesced_into).toBeNull();
    });
  });

  it("ADR-0020: one sender or subscription cannot consume another route's owner budget", async () => {
    await inWorld(async (w) => {
      const primary = await configure(w);
      const history: string[] = [];
      for (let i = 0; i < 10; i++) history.push((await acceptAndSchedule(w.storage, () => send(w, `historical-${i}`), () => w.wake.nextDue())).id);
      for (const contributionId of history) {
        const job = w.storage.sql.exec<{ id: string }>("SELECT id FROM delivery_jobs WHERE contribution_id=?", contributionId).one();
        w.storage.sql.exec("UPDATE delivery_jobs SET state='failed',attempt_count=6,terminal_reason='http_503',finished_at=? WHERE id=?", w.now() - 1, job.id);
        for (let attempt = 1; attempt <= 6; attempt++) w.storage.sql.exec("INSERT INTO delivery_attempts(id,job_id,subscription_id,owner_id,attempt,at,finished_at,outcome) VALUES(?,?,?,?,?,?,?,'http_503')", crypto.randomUUID(), job.id, primary.id, w.owner.ownerId, attempt, w.now() - 1000, w.now() - 900);
      }
      const secondConversation = w.store.createConversation(w.owner, "Another conversation").id;
      w.store.invite(w.owner, secondConversation, w.receiver.actorId);
      const secondWorld = { ...w, conversation: secondConversation };
      await configure(secondWorld);
      const otherSender = w.store.enrollAgent(w.owner, "Separate sender");
      w.store.issueCredential(w.owner, otherSender.actorId, "token", "separate-sender", 90);
      const otherContext = w.store.authenticate("separate-sender");
      w.store.invite(w.owner, w.conversation, otherSender.actorId);
      w.store.invite(w.owner, secondConversation, otherSender.actorId);
      const subscriptionLimited = await acceptAndSchedule(w.storage, () => send({ ...w, owner: otherContext }, "subscription-limited"), () => w.wake.nextDue());
      const senderLimited = await acceptAndSchedule(w.storage, () => send(secondWorld, "sender-limited"), () => w.wake.nextDue());
      const permitted = await acceptAndSchedule(w.storage, () => send({ ...secondWorld, owner: otherContext }, "permitted"), () => w.wake.nextDue());
      const count = w.calls.length;
      await w.wake.process(16);
      expect(w.calls).toHaveLength(count + 1);
      expect(w.calls.at(-1)!.body.data.contributionId).toBe(permitted.id);
      for (const contributionId of [subscriptionLimited.id, senderLimited.id]) expect(w.storage.sql.exec<{ state: string; terminal_reason: string }>("SELECT state,terminal_reason FROM delivery_jobs WHERE contribution_id=?", contributionId).one()).toMatchObject({ state: "queued", terminal_reason: "budget_deferred" });
    });
  });
});
