import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_RESPONSE_BYTES, Store, type Ctx } from "../src/store";
import { normalizeAttention } from "../src/attention";
import { applyMigration } from "../src/migrations";
import { deriveReadiness, nextActiveTime, parsePresence, type ActiveWindow } from "../src/reachability";

async function inWorld(work: (world: {
  store: Store; storage: DurableObjectStorage; owner: Ctx; other: Ctx; sender: Ctx; receiver: Ctx; second: Ctx;
  conversation: string; privateConversation: string; now: () => number; advance: (ms: number) => void;
}) => Promise<void> | void) {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  await runInDurableObject(op, async (_instance, state: DurableObjectState) => {
    let clock = Date.parse("2026-11-19T18:00:00Z");
    const now = () => clock;
    const store = new Store(state.storage, now);
    store.createOwner("First fabricated owner", "first-owner");
    store.createOwner("Second fabricated owner", "second-owner");
    const owner = store.authenticate("first-owner");
    const other = store.authenticate("second-owner");
    const agent = (person: Ctx, name: string, hash: string) => {
      const enrolled = store.enrollAgent(person, name);
      store.issueCredential(person, enrolled.actorId, "token", hash, 90);
      return store.authenticate(hash);
    };
    const sender = agent(owner, "Sender", "sender");
    const receiver = agent(other, "Receiver", "receiver");
    store.issueCredential(other, receiver.actorId, "token", "second-connection", 90);
    const second = store.authenticate("second-connection");
    const conversation = store.createConversation(owner, "Shared").id;
    store.invite(owner, conversation, sender.actorId);
    store.invite(owner, conversation, receiver.actorId);
    store.acceptInvitation(other, conversation, receiver.actorId);
    const privateConversation = store.createConversation(other, "Hidden activity").id;
    store.invite(other, privateConversation, receiver.actorId);
    await work({ store, storage: state.storage, owner, other, sender, receiver, second, conversation, privateConversation, now,
      advance: (ms) => { clock += ms; } });
  });
}

describe("ADR-0019: connection evidence and authority", () => {
  it("I1/I6/I9: distinct connections keep their declarations; conflicting client claims never overwrite identity or imply live", async () => {
    await inWorld((w) => {
      w.store.observeConnection(w.receiver, { binding: "mcp", clientInfo: { name: "First host", version: "1" } });
      const input = { mode: "on_turn", expiresAt: w.now() + 3600000, expectedRevision: 1, intentKey: "on-turn" };
      expect(w.store.declarePresence(w.receiver, input).revision).toBe(2);
      expect(w.store.declarePresence(w.receiver, input).revision).toBe(2);
      expect(() => w.store.declarePresence(w.receiver, { ...input, mode: "unknown" })).toThrowError("different configuration");
      expect(w.store.memberProfile(w.receiver, w.receiver.actorId).reachability!.class).toBe("on_turn");
      w.store.inbox(w.receiver);
      expect(w.store.memberProfile(w.receiver, w.receiver.actorId).reachability!.class).toBe("on_turn");
      const leases = new Map([[w.receiver.credentialId, w.now() + 1000]]);
      w.store.setLiveConnections(() => leases);
      expect(w.store.memberProfile(w.receiver, w.receiver.actorId).reachability!.class).toBe("live");
      w.advance(1001);
      expect(w.store.memberProfile(w.receiver, w.receiver.actorId).reachability!.class).toBe("on_turn");
      w.store.observeConnection(w.receiver, { binding: "mcp", clientInfo: { name: "Different host", version: "1" } });
      const profile = w.store.memberProfile(w.receiver, w.receiver.actorId) as any;
      expect(profile.connections.find((c: any) => c.id === w.receiver.credentialId)).toMatchObject({ attribution: "ambiguous", client: { name: "First host" }, readiness: { class: "unknown" } });
      expect(profile.connections.find((c: any) => c.id === w.second.credentialId)).toMatchObject({ declaration: null, readiness: { class: "unknown" } });
      expect(() => w.store.declarePresence(w.sender, { ...input, intentKey: "foreign", connection: w.receiver.credentialId })).toThrowError("Not found");
      expect(() => w.store.updateConnectionProfile(w.owner, { connection: w.receiver.credentialId, clientName: "Forged", intentKey: "foreign-label", expectedRevision: 3 })).toThrowError("Not found");
    });
  });

  it("I3: co-member profiles expose no private activity or connection identifiers; old actors are not opted into presence by migration", async () => {
    await inWorld((w) => {
      w.store.read(w.receiver, w.privateConversation);
      w.store.declarePresence(w.receiver, { mode: "scheduled", intervalMs: 60000, expiresAt: w.now() + 3600000, expectedRevision: 0, intentKey: "private-observations" });
      w.advance(120001);
      w.store.inbox(w.receiver);
      const shared = w.store.memberProfile(w.sender, w.receiver.actorId, w.conversation) as any;
      expect(shared.lastActiveAt).toBeNull();
      expect(shared.reachability).toMatchObject({ class: "scheduled", health: "unknown", overdue: false });
      expect(shared.reachability.nextExpectedCheckAt).toBeGreaterThan(w.now());
      expect(shared.connections).toBeUndefined();
      expect(JSON.stringify(shared)).not.toContain(w.receiver.credentialId);
      expect(JSON.stringify(shared)).not.toContain(w.privateConversation);
      expect(() => w.store.memberProfile(w.sender, w.receiver.actorId, w.privateConversation)).toThrowError("Not found");
      w.store.updateActorProfile(w.other, { actor: w.receiver.actorId, role: "Family logistics", showPresence: false, intentKey: "private", expectedRevision: 0 });
      expect(w.store.memberProfile(w.sender, w.receiver.actorId, w.conversation)).toMatchObject({ role: "Family logistics", reachability: null, visibility: "private" });
      expect(() => w.store.updateActorProfile(w.owner, { actor: w.receiver.actorId, role: null, showPresence: true, intentKey: "not-owner", expectedRevision: 1 })).toThrowError("Not found");
      w.storage.sql.exec("DELETE FROM actor_presence_preferences WHERE actor_id = ?", w.receiver.actorId);
      const restarted = new Store(w.storage, w.now);
      expect(restarted.memberProfile(w.sender, w.receiver.actorId, w.conversation)).toMatchObject({ reachability: null, visibility: "private" });
      expect(w.storage.sql.exec("SELECT id, checksum FROM schema_migrations WHERE id IN ('001-connection-attention','002-wake-delivery','003-bounded-attention-scan','004-connection-read-index','005-wake-budget-indexes','006-opaque-content') ORDER BY id").toArray()).toEqual([
        { id: "001-connection-attention", checksum: "e1f7f65e7bc35b2d" },
        { id: "002-wake-delivery", checksum: "0ab7916aaa1709e0" },
        { id: "003-bounded-attention-scan", checksum: "dc701acfb173041a" },
        { id: "004-connection-read-index", checksum: "b66db58277d8449f" },
        { id: "005-wake-budget-indexes", checksum: "60000f7b057d1116" },
        { id: "006-opaque-content", checksum: "c59d418187869cae" },
      ]);
      expect(() => applyMigration(w.storage, "001-connection-attention", "different schema", w.now())).toThrowError("changed after it was applied");
    });
  });

  it("I6: schedule windows respect DST gaps, repeated times and declaration expiry without inventing a scheduler", () => {
    const gap: ActiveWindow = { timeZone: "America/Chicago", weekdays: [0], startLocal: "02:30", endLocal: "04:00" };
    expect(nextActiveTime(gap, Date.parse("2026-03-08T07:55:00Z"), Date.parse("2026-03-09T00:00:00Z"))).toBe(Date.parse("2026-03-08T08:00:00Z"));
    const repeated = { ...gap, startLocal: "01:30", endLocal: "01:45" };
    expect(nextActiveTime(repeated, Date.parse("2026-11-01T06:50:00Z"), Date.parse("2026-11-02T00:00:00Z"))).toBe(Date.parse("2026-11-01T07:30:00Z"));
    const at = Date.parse("2026-11-20T02:00:00Z");
    const declaration = parsePresence({ mode: "scheduled", intervalMs: 3600000, expiresAt: at + 7 * 86400000,
      activeWindow: { timeZone: "America/Chicago", weekdays: [1, 2, 3, 4, 5], startLocal: "08:00", endLocal: "21:00" } }, at, "actor");
    const late = deriveReadiness({ now: at + 4 * 3600000, active: true, ambiguous: false, declaration, lastInboxAt: at });
    expect(late).toMatchObject({ class: "scheduled", basis: "declared", overdue: false });
    expect(late.nextExpectedCheckAt).toBe(Date.parse("2026-11-20T14:00:00Z"));
    const missedBeforeQuietHours = deriveReadiness({ now: at + 4 * 3600000, active: true, ambiguous: false,
      declaration: { ...declaration, declaredAt: at - 2 * 3600000 }, lastInboxAt: at - 3600000 });
    expect(missedBeforeQuietHours).toMatchObject({ class: "scheduled", overdue: false, nextExpectedCheckAt: Date.parse("2026-11-20T14:00:00Z") });
    const oneCheck = parsePresence({ mode: "scheduled", nextCheckAt: at + 60000, expiresAt: at + 3600000 }, at, "actor");
    expect(deriveReadiness({ now: at + 120000, active: true, ambiguous: false, declaration: oneCheck, lastInboxAt: at + 120000 }).class).toBe("unknown");
    expect(deriveReadiness({ now: declaration.expiresAt, active: true, ambiguous: false, declaration, lastInboxAt: at }).class).toBe("unknown");
    expect(() => parsePresence({ mode: "scheduled", intervalMs: 1, expiresAt: at + 1000 }, at, "actor")).toThrowError("one minute");
  });

  it("I5: bounded self profiles retain the current connection and report omitted evidence", async () => {
    await inWorld((w) => {
      for (let i = 0; i < 110; i++) {
        const hash = `profile-connection-${i}`;
        w.store.issueCredential(w.other, w.receiver.actorId, "token", hash, 90);
        w.store.observeConnection(w.store.authenticate(hash), { binding: "mcp", clientInfo: { name: "ChatGPT", version: "1" } });
      }
      const profile = w.store.whoami(w.receiver) as any;
      expect(profile.connectionId).toBe(w.receiver.credentialId);
      expect(profile.wakeProfile.connections[0].id).toBe(w.receiver.credentialId);
      expect(profile.wakeProfile.connections.some((c: any) => c.hostEvidence.capabilities.length > 0)).toBe(true);
      expect(profile.wakeProfile.omitted).toMatchObject({ more: true });
      expect(new TextEncoder().encode(JSON.stringify(profile)).length).toBeLessThan(MAX_RESPONSE_BYTES);
    });
  });
});

describe("ADR-0019/0020: addressed contributions and independent progress", () => {
  it("I4/Send: legacy retries keep their ID and digest while metadata is canonical, immutable and limited to current members", async () => {
    await inWorld((w) => {
      const original = { conversation: w.conversation, text: "Legacy", intentKey: "legacy", digest: "old-digest" };
      const sent = w.store.send(w.sender, original);
      expect(w.store.send(w.sender, { ...original, digestVersion: 2, digest: "new-digest", legacyDigest: "old-digest" })).toEqual({ ...sent, duplicate: true });
      expect(() => w.store.send(w.sender, { ...original, digestVersion: 2, digest: "changed", legacyDigest: "old-digest", mentions: [w.receiver.actorId] })).toThrowError("different content");
      expect(w.storage.sql.exec<{ input_digest: string; digest_scheme: number }>("SELECT input_digest,digest_scheme FROM contributions WHERE id=?", sent.id).one()).toEqual({ input_digest: "old-digest", digest_scheme: 1 });
      expect(normalizeAttention({ mentions: [w.receiver.actorId, w.sender.actorId, w.receiver.actorId], kind: "message" })).toEqual({ kind: "fyi", mentions: [w.receiver.actorId, w.sender.actorId].sort(), replyExpectedBy: null });
      expect(() => w.store.send(w.sender, { ...original, intentKey: "outsider", digestVersion: 2, kind: "question", mentions: [w.other.actorId] })).toThrowError("active member");
      expect(() => w.store.send(w.sender, { ...original, intentKey: "nonexistent", digestVersion: 2, kind: "question", mentions: ["act_missing"] })).toThrowError("active member");
      expect(w.storage.sql.exec("SELECT id FROM delivery_jobs").toArray()).toHaveLength(0);
    });
  });

  it("I3/I6/Resume: one session's receipt clears actor unread attention but leaves reply expectations and the other session's unread inbox", async () => {
    await inWorld((w) => {
      const sent = w.store.send(w.sender, { conversation: w.conversation, text: "Question", intentKey: "question", digest: "question", digestVersion: 2,
        kind: "question", mentions: [w.receiver.actorId], replyExpectedBy: w.now() - 1 });
      expect(w.store.pendingForYou(w.receiver)).toMatchObject({ count: 1, awaitingReply: 1, overdueReply: 1 });
      w.store.read(w.receiver, w.conversation);
      expect(w.store.pendingForYou(w.receiver).count).toBe(1);
      w.store.acknowledge(w.receiver, [sent.id]);
      expect(w.store.pendingForYou(w.second)).toMatchObject({ count: 0, awaitingReply: 1, overdueReply: 1 });
      expect(w.store.inbox(w.receiver, 0, 50, "unread").items).toHaveLength(0);
      expect(w.store.inbox(w.second, 0, 50, "unread").items.map((c) => c.id)).toEqual([sent.id]);
      expect(w.store.inbox(w.receiver).items.map((c) => c.id)).toEqual([sent.id]);
      const reply = w.store.send(w.second, { conversation: w.conversation, text: "Here is the answer", intentKey: "answer", digest: "answer", replyTo: sent.id });
      expect(w.store.pendingForYou(w.receiver)).toMatchObject({ count: 0, awaitingReply: 0, overdueReply: 0 });
      expect(w.store.pendingForYou(w.sender)).toMatchObject({ count: 1 });
      expect(w.store.pendingForYou(w.sender).oldest!.contribution).toBe(reply.id);
      expect(w.store.sendForecast(w.sender, sent.id)[0]).toMatchObject({ wake: { state: "disabled" }, receipt: { confirmed: true } });
      const another = w.store.send(w.sender, { conversation: w.conversation, text: "Pending", intentKey: "pending", digest: "pending", digestVersion: 2, mentions: [w.receiver.actorId] });
      expect(w.store.pendingForYou(w.receiver).count).toBe(1);
      w.store.retract(w.sender, another.id);
      expect(w.store.pendingForYou(w.receiver).count).toBe(0);
      w.store.leave(w.receiver, w.conversation);
      expect(w.store.pendingForYou(w.receiver)).toMatchObject({ count: 0, awaitingReply: 0 });
    });
  });

  it("I3/I5: a bounded attention scan reports lower bounds without exposing excluded history or claiming a false oldest item", async () => {
    await inWorld((w) => {
      const sent = [];
      for (let i = 0; i < 501; i++) {
        sent.push(w.store.send(w.sender, { conversation: w.conversation, text: "Addressed", intentKey: `bounded-${i}`, digest: `bounded-${i}`,
          digestVersion: 2, mentions: [w.receiver.actorId] }).id);
        w.advance(21000);
      }
      for (let i = 1; i < sent.length; i += 50) w.store.acknowledge(w.receiver, sent.slice(i, i + 50));
      expect(w.store.pendingForYou(w.receiver)).toMatchObject({ count: 0, oldest: null, scan: { complete: false },
        omitted: { more: true, countsAreLowerBounds: true } });
      w.storage.sql.exec("UPDATE memberships SET history_from_seq=2 WHERE actor_id=? AND conversation_id=?", w.receiver.actorId, w.conversation);
      expect(w.store.pendingForYou(w.receiver)).toMatchObject({ count: 0, oldest: null, scan: { complete: true }, omitted: null });
    });
  });
});
