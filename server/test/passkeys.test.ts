import { exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const go = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const postJson = (path: string, body: unknown, cookie = "", origin = BASE) =>
  go(path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));

function cbor(value: unknown): Uint8Array {
  const head = (major: number, n: number) =>
    n < 24 ? new Uint8Array([(major << 5) | n]) : n < 256 ? new Uint8Array([(major << 5) | 24, n]) : new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") { const t = new TextEncoder().encode(value); return concat(head(3, t.length), t); }
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value as object);
  return concat(head(5, entries.length), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

function derSignature(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.slice(i);
    if (v[0] & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([2, v.length]), v);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

async function authenticator(zeroCounter = false) {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
  const credentialId = crypto.getRandomValues(new Uint8Array(16));
  const rpIdHash = await sha256(new TextEncoder().encode("cayapa.test"));
  let counter = 0;
  const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, unb64(jwk.x!)], [-3, unb64(jwk.y!)]]));
  return {
    id: b64(credentialId),
    async create(options: any, origin = BASE) {
      const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
      const authData = concat(rpIdHash, new Uint8Array([0x45, 0, 0, 0, 0]), new Uint8Array(16), new Uint8Array([0, credentialId.length]), credentialId, cose);
      const attestationObject = cbor({ fmt: "none", attStmt: {}, authData });
      return { id: b64(credentialId), rawId: b64(credentialId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(clientData), attestationObject: b64(attestationObject), transports: ["internal"] } };
    },
    async get(options: any, origin = BASE) {
      if (!zeroCounter) counter++;
      const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }));
      const authData = concat(rpIdHash, new Uint8Array([0x05, 0, 0, 0, counter]));
      const signed = concat(authData, await sha256(clientData));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed as BufferSource));
      return { id: b64(credentialId), rawId: b64(credentialId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(derSignature(raw)) } };
    },
  };
}

let ownerPromise: Promise<any> | null = null;
const owner = () =>
  (ownerPromise ??= go("/admin/bootstrap", { method: "POST", headers: { Authorization: "Bearer test-admin-token", "Content-Type": "application/json" }, body: JSON.stringify({ name: "Eduardo" }) })
    .then((r) => r.json<any>())
    .then((r) => r.value));
async function tokenSession(token: string) {
  const res = await go("/login", { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, next: "/console" }).toString() });
  return res.headers.getSetCookie()[0].split(";")[0];
}

describe("passkey sign-in", () => {
  it("registers a passkey for a signed-in owner and signs in with it, without any token", async () => {
    const ed = await owner();
    const session = await tokenSession(ed.token);
    const device = await authenticator();

    const regOptions = await (await postJson("/passkey/register/options", {}, session)).json<any>();
    expect(regOptions.ok).toBe(true);
    expect(regOptions.value.rp.id).toBe("cayapa.test");
    const registered = await (await postJson("/passkey/register/verify", { label: "Test phone", response: await device.create(regOptions.value) }, session)).json<any>();
    expect(registered.ok).toBe(true);
    expect(await (await go("/console", { headers: { Cookie: session } })).text()).toContain("Test phone");

    const loginOptions = await (await postJson("/passkey/login/options", {})).json<any>();
    const assertion = await device.get(loginOptions.value);
    const signedIn = await postJson("/passkey/login/verify", { next: "/console", response: assertion });
    expect(signedIn.status).toBe(200);
    expect((await signedIn.json<any>()).value.next).toBe("/console");
    const passkeySession = signedIn.headers.getSetCookie()[0].split(";")[0];
    const console = await go("/console", { headers: { Cookie: passkeySession } });
    expect(console.status).toBe(200);
    expect(await console.text()).toContain("Signed in as <b>Eduardo</b>");

    const replay = await postJson("/passkey/login/verify", { response: assertion });
    expect(replay.status).toBe(401);
  });

  it("refuses a wrong origin, an unknown passkey, an agent session and a cross-site request", async () => {
    const ed = await owner();
    const session = await tokenSession(ed.token);
    const device = await authenticator();
    const regOptions = await (await postJson("/passkey/register/options", {}, session)).json<any>();
    const wrongOrigin = await (await postJson("/passkey/register/verify", { response: await device.create(regOptions.value, "https://evil.test") }, session)).json<any>();
    expect(wrongOrigin.ok).toBe(false);

    const stranger = await authenticator();
    const loginOptions = await (await postJson("/passkey/login/options", {})).json<any>();
    expect((await postJson("/passkey/login/verify", { response: await stranger.get(loginOptions.value) })).status).toBe(401);

    const enrolled = await (await go("/v0/enroll_agent", { method: "POST", headers: { Authorization: `Bearer ${ed.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Agent" }) })).json<any>();
    const issued = await (await go("/v0/issue_token", { method: "POST", headers: { Authorization: `Bearer ${ed.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ actor: enrolled.value.actorId }) })).json<any>();
    const agentOptions = await (await postJson("/passkey/register/options", {}, await tokenSession(issued.value.token))).json<any>();
    expect(agentOptions.ok).toBe(false);

    expect((await postJson("/passkey/login/options", {}, "", "https://evil.test")).status).toBe(403);
  });

  it("stops signing in with a removed passkey", async () => {
    const ed = await owner();
    const session = await tokenSession(ed.token);
    const device = await authenticator();
    const regOptions = await (await postJson("/passkey/register/options", {}, session)).json<any>();
    await postJson("/passkey/register/verify", { label: "Old laptop", response: await device.create(regOptions.value) }, session);
    const list = await (await go("/v0/list_passkeys", { method: "POST", headers: { Authorization: `Bearer ${ed.token}`, "Content-Type": "application/json" }, body: "{}" })).json<any>();
    const old = list.value.find((k: any) => k.label === "Old laptop");
    const removed = await go("/console/remove-passkey", { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", Cookie: session }, body: new URLSearchParams({ passkey: old.id }).toString() });
    expect(removed.status).toBe(303);
    const loginOptions = await (await postJson("/passkey/login/options", {})).json<any>();
    expect((await postJson("/passkey/login/verify", { response: await device.get(loginOptions.value) })).status).toBe(401);
  });

  it("refuses a replayed sign-in even from a passkey that never counts up", async () => {
    const ed = await owner();
    const session = await tokenSession(ed.token);
    const device = await authenticator(true);
    const regOptions = await (await postJson("/passkey/register/options", {}, session)).json<any>();
    await postJson("/passkey/register/verify", { response: await device.create(regOptions.value) }, session);
    const loginOptions = await (await postJson("/passkey/login/options", {})).json<any>();
    const assertion = await device.get(loginOptions.value);
    expect((await postJson("/passkey/login/verify", { response: assertion })).status).toBe(200);
    expect((await postJson("/passkey/login/verify", { response: assertion })).status).toBe(401);
  });
});

describe("passkey sessions", () => {
  it("ends on sign-out and when its passkey is removed, but never touches a pasted owner token", async () => {
    const ed = await owner();
    const tokenCookie = await tokenSession(ed.token);
    const device = await authenticator();
    const regOptions = await (await postJson("/passkey/register/options", {}, tokenCookie)).json<any>();
    await postJson("/passkey/register/verify", { label: "Session phone", response: await device.create(regOptions.value) }, tokenCookie);
    const signIn = async () => {
      const options = await (await postJson("/passkey/login/options", {})).json<any>();
      const res = await postJson("/passkey/login/verify", { response: await device.get(options.value) });
      return res.headers.getSetCookie()[0].split(";")[0];
    };
    const consoleStatus = async (cookie: string) => (await go("/console", { headers: { Cookie: cookie } })).status;

    const s1 = await signIn();
    expect(await consoleStatus(s1)).toBe(200);
    await go("/logout", { method: "POST", headers: { Origin: BASE, Cookie: s1 } });
    expect(await consoleStatus(s1)).toBe(303);

    const s2 = await signIn();
    const list = await (await go("/v0/list_passkeys", { method: "POST", headers: { Authorization: `Bearer ${ed.token}`, "Content-Type": "application/json" }, body: "{}" })).json<any>();
    const phone = list.value.find((k: any) => k.label === "Session phone");
    await go("/console/remove-passkey", { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", Cookie: tokenCookie }, body: new URLSearchParams({ passkey: phone.id }).toString() });
    expect(await consoleStatus(s2)).toBe(303);

    await go("/logout", { method: "POST", headers: { Origin: BASE, Cookie: tokenCookie } });
    expect(await consoleStatus(await tokenSession(ed.token))).toBe(200);
  });
});
