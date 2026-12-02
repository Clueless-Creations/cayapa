import { applyMigration } from "./migrations";

const TEN_MINUTES = 600_000;
const DAY = 86_400_000;
export type EmailPurpose = "link" | "login";

export function migrateEmailSignIn(storage: DurableObjectStorage, now: number) {
  applyMigration(storage, "012-owner-email", `
CREATE INDEX email_reauth ON audit(credential_id, at) WHERE outcome='ok' AND operation IN ('passkey_login','cloudflare_login');
CREATE TABLE email_identity (actor TEXT PRIMARY KEY REFERENCES actors(id), address_hash TEXT NOT NULL UNIQUE);
CREATE TABLE email_challenge (browser_hash TEXT PRIMARY KEY, address_hash TEXT NOT NULL, actor TEXT NOT NULL, purpose TEXT NOT NULL, destination_hash TEXT NOT NULL, proof TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL);
CREATE INDEX email_challenge_expiry ON email_challenge(expires);
CREATE TABLE email_send_budget (address_hash TEXT NOT NULL, sent INTEGER NOT NULL);
CREATE INDEX email_budget_time ON email_send_budget(sent);
CREATE INDEX email_budget_address ON email_send_budget(address_hash,sent);
CREATE TABLE email_session (credential TEXT PRIMARY KEY REFERENCES credentials(id), actor TEXT NOT NULL);
CREATE INDEX email_session_actor ON email_session(actor);
`, now);
}

export class EmailSignIn {
  constructor(private storage: DurableObjectStorage, private now = Date.now) {}

  start(purpose: EmailPurpose, actor: string | null, address: string, browser: string, destination: string, proof: string): boolean {
    const sql = this.storage.sql;
    const now = this.now();
    return this.storage.transactionSync(() => {
      sql.exec("DELETE FROM email_challenge WHERE expires <= ?", now);
      sql.exec("DELETE FROM email_send_budget WHERE sent <= ?", now - DAY);
      const identity = sql.exec<{actor: string}>("SELECT actor FROM email_identity WHERE address_hash=?", address).toArray()[0];
      if (purpose === "login") actor = identity?.actor ?? null;
      if (!actor || (purpose === "link" && (identity || sql.exec("SELECT 1 FROM email_identity WHERE actor=?", actor).toArray().length))) return false;
      const prior = sql.exec<{actor: string; address_hash: string; purpose: string; destination_hash: string}>("SELECT actor,address_hash,purpose,destination_hash FROM email_challenge WHERE browser_hash=?", browser).toArray()[0];
      if (prior && (prior.actor !== actor || prior.address_hash !== address || prior.purpose !== purpose || prior.destination_hash !== destination)) return false;
      const daily = sql.exec<{n: number}>("SELECT COUNT(*) AS n FROM email_send_budget").one().n;
      const recent = sql.exec<{n: number; latest: number | null}>("SELECT COUNT(*) AS n, MAX(sent) AS latest FROM email_send_budget WHERE address_hash=?", address).one();
      if (daily >= 50 || recent.n >= 6 || (recent.latest !== null && recent.latest > now - 60_000)) return false;
      sql.exec("INSERT INTO email_send_budget (address_hash,sent) VALUES (?,?)", address, now);
      sql.exec("INSERT INTO email_challenge VALUES (?,?,?,?,?,?,?,0) ON CONFLICT(browser_hash) DO UPDATE SET proof=excluded.proof, expires=excluded.expires, attempts=0", browser, address, actor, purpose, destination, proof, now + TEN_MINUTES);
      return true;
    });
  }

  finish(purpose: EmailPurpose, ownerActor: string | null, browser: string, proof: string, issue: (actor: string) => string) {
    const sql = this.storage.sql;
    return this.storage.transactionSync(() => {
      const row = sql.exec<{actor: string; address_hash: string; proof: string}>("UPDATE email_challenge SET attempts=attempts+1 WHERE browser_hash=? AND purpose=? AND expires>? AND attempts<5 RETURNING actor,address_hash,proof", browser, purpose, this.now()).toArray()[0];
      if (!row || row.proof !== proof || (purpose === "link" && row.actor !== ownerActor)) return false;
      sql.exec("DELETE FROM email_challenge WHERE browser_hash=?", browser);
      if (purpose === "link") return sql.exec("INSERT INTO email_identity(actor,address_hash) VALUES(?,?) ON CONFLICT DO NOTHING RETURNING actor", row.actor, row.address_hash).toArray().length === 1;
      if (!sql.exec("SELECT 1 FROM email_identity WHERE actor=? AND address_hash=?", row.actor, row.address_hash).toArray().length) return false;
      sql.exec("DELETE FROM email_session WHERE credential IN (SELECT id FROM credentials WHERE revoked_at IS NOT NULL OR expires_at<=?)", this.now());
      const credential = issue(row.actor);
      sql.exec("INSERT INTO email_session VALUES (?,?)", credential, row.actor);
      return true;
    });
  }

  recent(credential: string) {
    return this.storage.sql.exec("SELECT 1 FROM audit WHERE credential_id=? AND at>? AND outcome='ok' AND operation IN ('passkey_login','cloudflare_login') LIMIT 1", credential, this.now() - TEN_MINUTES).toArray().length === 1;
  }

  linked(actor: string) {
    return this.storage.sql.exec("SELECT 1 FROM email_identity WHERE actor=?", actor).toArray().length === 1;
  }

  unlink(actor: string) {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      sql.exec("DELETE FROM email_identity WHERE actor=?", actor);
      sql.exec("DELETE FROM email_challenge WHERE actor=?", actor);
      sql.exec("UPDATE credentials SET revoked_at=?,revoked_at_global_seq=(SELECT value FROM meta WHERE key='global_seq') WHERE id IN (SELECT credential FROM email_session WHERE actor=?) AND revoked_at IS NULL", this.now(), actor);
      sql.exec("DELETE FROM email_session WHERE actor=?", actor);
      sql.exec("UPDATE meta SET value=value+1 WHERE key='auth_revision'");
    });
  }
}
