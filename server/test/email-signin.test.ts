import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { handleHtml } from "../src/html";
import { COOKIE } from "../src/ui";
import type { Result } from "../src/operator";
import type { Env } from "../src/env";
import { runInDurableObject } from "cloudflare:test";

const origin = "https://cayapa.test";

it("links a proven mailbox to one authenticated owner and opens only that owner's requested destination", async () => {
  const op = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  const owner = await op.bootstrapOwner("Mailbox fixture");
  const other = await op.bootstrapOwner("Second mailbox fixture");
  const inbox: string[] = [];
  const config = { ...env, OPERATOR: env.OPERATOR, PUBLIC_URL: origin, MIGRATION_012_PITR: "required", EMAIL_FROM: "test@example.test", EMAIL: {async send(message: {text: string}) {
    inbox.push(message.text.match(/\b\d{6}\b/)![0]);
  }}} as unknown as Env;
  const email = "fixture@example.test";
  async function fresh(ownerId: string) {
    const attempt = crypto.randomUUID();
    await op.beginAccessLogin(attempt, ownerId, "fixture");
    return COOKIE + "=" + await op.completeAccessLogin(attempt, ownerId, Date.now() + 3600000);
  }
  const ownerCookie = await fresh(owner.ownerId);
  const otherCookie = await fresh(other.ownerId);
  const visit = (path: string, cookie: string, data?: Record<string,string>, requestOrigin = origin, instance = config) => {
    const url = new URL(path, origin);
    return handleHtml(new Request(url, {method: data ? "POST" : "GET", headers: {Cookie: cookie, Origin: requestOrigin}, body: data ? new URLSearchParams(data) : undefined}), instance, url);
  };
  const attempt = (response: Response) => response.headers.getSetCookie()[0]?.split(";")[0] || "";
  expect((await visit("/login/email/start", "", {email}, origin, {...config, EMAIL: undefined})).status).toBe(404);
  expect((await visit("/console/email/start", ownerCookie, {email}, "https://other.test")).status).toBe(403);
  expect((await visit("/console/email/start", "", {email})).status).toBe(303);
  expect((await visit("/console/email/start", COOKIE + "=" + owner.token, {email})).status).toBe(403);
  await op.joinWaitlist(email, "test-client");
  const unknown = await visit("/login/email/start", "", {email, next: "/agents"});
  expect(await unknown.text()).toContain("If this email is linked");
  expect(inbox.length).toBe(0);
  const link = await visit("/console/email/start", ownerCookie, {email, next: "/console"});
  expect(inbox.length).toBe(1);
  const credentials = {code: inbox[0], next: "/console"};
  expect((await visit("/console/email/verify", otherCookie + "; " + attempt(link), credentials)).status).toBe(400);
  expect((await visit("/console/email/verify", ownerCookie + "; " + attempt(link), credentials)).status).toBe(303);
  expect(await op.emailLinked(owner.token)).toBe(true);
  expect(await op.emailLinked(other.token)).toBe(false);
  expect((await visit("/console/email/verify", ownerCookie + "; " + attempt(link), credentials)).status).toBe(400);
  const releaseCooldown = () => runInDurableObject(op, async (_, state) => {state.storage.sql.exec("UPDATE email_send_budget SET sent=sent-61000");});
  await releaseCooldown();
  const second = await visit("/login/email/start", "", {email, next: "/agents"});
  expect(inbox.length).toBe(2);
  const jar = new Map<string,string>();
  function acceptCookies(response: Response) {
    for (const setCookie of response.headers.getSetCookie()) {
      const [key, value] = setCookie.split(";")[0].split("=");
      if (value) jar.set(key, value);
      else jar.delete(key);
    }
  }
  const browserCookie = () => [...jar].map(([key, value]) => key + "=" + value).join("; ");
  acceptCookies(second);
  const retried = await visit("/login/email/start", browserCookie(), {email, next: "/agents"});
  acceptCookies(retried);
  expect(inbox.length).toBe(2);
  expect((await visit("/login/email/verify", attempt(unknown), {code: inbox[1], next: "/agents"})).status).toBe(400);
  expect((await visit("/login/email/verify", attempt(second), {code: inbox[1], next: "/console"})).status).toBe(400);
  const signed = await visit("/login/email/verify", browserCookie(), {code: inbox[1], next: "/agents"});
  expect(signed.status).toBe(303);
  expect(signed.headers.get("location")).toBe("/agents");
  const session = signed.headers.getSetCookie().find(h => h.startsWith(COOKIE + "="))!.split(";")[0];
  const who = await op.call(session.slice(COOKIE.length + 1), "whoami") as Result<{actor:{id:string}}>;
  expect(who.ok && (who.value as {actor:{id:string}}).actor.id === owner.actorId).toBe(true);
  expect((await visit("/login/email/verify", attempt(second), {code: inbox[1], next: "/agents"})).status).toBe(400);
  await releaseCooldown();
  const capped = await visit("/login/email/start", "", {email, next: "/"});
  const wrong = inbox[2] === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i++) await visit("/login/email/verify", attempt(capped), {code: wrong, next: "/"});
  expect((await visit("/login/email/verify", attempt(capped), {code: inbox[2], next: "/"})).status).toBe(400);
  await releaseCooldown();
  const expired = await visit("/login/email/start", "", {email, next: "/"});
  await runInDurableObject(op, async (_, state) => {state.storage.sql.exec("UPDATE email_challenge SET expires=0");});
  expect((await visit("/login/email/verify", attempt(expired), {code: inbox[3], next: "/"})).status).toBe(400);
  expect((await visit("/console/email/remove", session, {})).status).toBe(403);
  await visit("/console/email/remove", ownerCookie, {});
  expect(await op.emailLinked(owner.token)).toBe(false);
  expect((await op.call(session.slice(COOKIE.length + 1), "whoami")).ok).toBe(false);
});

it("preserves the verified account, destination and send budget for an outstanding email attempt", async () => {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  const first = await op.bootstrapOwner("First");
  const second = await op.bootstrapOwner("Second");
  const enroll = async (owner: typeof first, address: string) => {
    const nonce = crypto.randomUUID();
    await op.beginAccessLogin(nonce, owner.ownerId, "isolated");
    const token = await op.completeAccessLogin(nonce, owner.ownerId, Date.now() + 3600000);
    await op.startEmail(token, "link", address, nonce, "123456", "/console", "isolated");
    expect(!!(await op.finishEmail(token, "link", nonce, "123456", "/console"))).toBe(true);
  };
  await enroll(first, "first@example.test");
  await enroll(second, "second@example.test");
  const resetBudget = () => runInDurableObject(op, async (_, state) => {state.storage.sql.exec("DELETE FROM email_send_budget");});
  await resetBudget();
  const browser = crypto.randomUUID();
  expect(await op.startEmail(null, "login", "first@example.test", browser, "456789", "/agents", "first")).toBe(true);
  await resetBudget();
  expect(await op.startEmail(null, "login", "second@example.test", browser, "654321", "/agents", "second")).toBe(false);
  expect(await op.startEmail(null, "login", "first@example.test", browser, "654321", "/console", "first")).toBe(false);
  const charged = await runInDurableObject(op, async (_, state) => state.storage.sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM email_send_budget").one().n);
  expect(charged).toBe(0);
  const signed = await op.finishEmail(null, "login", browser, "456789", "/agents");
  const who = await op.call(signed!.session!, "whoami") as Result<{actor:{id:string}}>;
  expect(who.ok && who.value.actor.id === first.actorId).toBe(true);
});
