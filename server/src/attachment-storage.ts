import { CayapaError } from "./errors";
import { applyMigration } from "./migrations";
import type { Ctx } from "./store";

import { ATTACHMENT_MAX_BYTES, ATTACHMENT_PART_BYTES, ATTACHMENT_MEDIA_TYPES } from "./attachment-contract";
const DAY = 86_400_000;
const MiB = 1024 * 1024;
const invalid = (message: string) => new CayapaError("invalid", message);
const missing = () => new CayapaError("not_found", "File unavailable");
const conflict = () => new CayapaError("conflict", "File transfer conflicts with the previous request");
const quota = () => new CayapaError("rate_limited", "File sharing limit reached");
export type Attachment = { id: string; name: string; mediaType: string; size: number; expiresAt?: number };
type Stored = Attachment & { conversation: string; actor: string; offset: number; contribution: string | null; expires: number };
type Fields = Record<string, unknown>;

function verifyContent(type: string, bytes: Uint8Array<ArrayBuffer>) {
  const matches = (offset: number, signature: number[]) => signature.every((byte, i) => bytes[offset+i] === byte);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0;
  if (type === "image/png" && bytes.length >= 33 && matches(0, [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82])) {
    width = view.getUint32(16); height = view.getUint32(20);
  } else if (type === "image/jpeg" && matches(0,[255,216])) {
    let pos = 2;
    while (pos + 8 < bytes.length && bytes[pos++] === 255) {
      while (bytes[pos] === 255) pos++;
      const marker = bytes[pos++];
      if (marker === 218 || marker === 217 || pos + 7 > bytes.length) break;
      const length = view.getUint16(pos);
      if (length < 2 || pos + length > bytes.length) break;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 8) {
        height = view.getUint16(pos + 3); width = view.getUint16(pos + 5); break;
      }
      pos += length;
    }
  } else if (type === "application/pdf" && matches(0,[37,80,68,70,45])) return;
  else if (type === "text/plain" || type === "text/markdown") {
    try { new TextDecoder("utf-8",{fatal:true}).decode(bytes); if (!bytes.includes(0)) return; } catch {}
  }
  if (!width || !height || width * height > 16_000_000) throw invalid("File contents must match the selected type. Images must be at most 16 megapixels.");
}

export class Files {
  constructor(private sql: SqlStorage, private now: () => number) {}

  static migrate(storage: DurableObjectStorage, now: number) {
    applyMigration(storage, "013-conversation-files", `
ALTER TABLE contributions ADD COLUMN attachment_manifest TEXT;
CREATE TABLE attachments (id TEXT PRIMARY KEY, actor TEXT NOT NULL, owner TEXT NOT NULL, conversation TEXT NOT NULL, intent TEXT NOT NULL, name TEXT NOT NULL, mediaType TEXT NOT NULL, size INTEGER NOT NULL, offset INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, contribution TEXT, UNIQUE(actor,intent));
CREATE INDEX attachments_owner ON attachments(owner);
CREATE INDEX attachments_expiry ON attachments(expires);
CREATE INDEX attachments_message ON attachments(contribution);
CREATE TABLE attachment_parts (file TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE, offset INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(file,offset));
CREATE TABLE file_usage (owner TEXT NOT NULL, day INTEGER NOT NULL, reserved INTEGER NOT NULL DEFAULT 0, reads INTEGER NOT NULL DEFAULT 0, ingress INTEGER NOT NULL DEFAULT 0, starts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day,owner));
CREATE TRIGGER remove_contribution_files AFTER UPDATE OF removed_at ON contributions WHEN NEW.removed_at IS NOT NULL AND OLD.attachment_manifest IS NOT NULL BEGIN DELETE FROM attachments WHERE contribution=NEW.id; UPDATE contributions SET attachment_manifest=NULL WHERE id=NEW.id; END;
`,now);
  }

  nextDue(): number | null {
    return this.sql.exec<{at:number|null}>("SELECT MIN(expires) AS at FROM attachments").one().at;
  }
  cleanup() {
    this.sql.exec("DELETE FROM attachments WHERE id IN (SELECT id FROM attachments WHERE expires<=? ORDER BY expires LIMIT 4)",this.now());
    this.sql.exec("DELETE FROM file_usage WHERE day<?", Math.floor(this.now()/DAY)-1);
  }

  private writeAccess(ctx: Ctx, conversation: string) {
    if (!this.sql.exec(`SELECT 1 FROM memberships m JOIN conversations c ON c.id=m.conversation_id WHERE m.actor_id=? AND c.id=? AND m.role='member' AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.direct_ended_by IS NULL`,ctx.actorId,conversation).toArray().length) throw missing();
  }

  private row(id: string): Stored {
    const row = this.sql.exec<Stored & Record<string, SqlStorageValue>>("SELECT id,actor,conversation,name,mediaType,size,offset,expires,contribution FROM attachments WHERE id=? AND expires>?",id,this.now()).toArray()[0];
    if (!row) throw missing();
    return row;
  }

  private staged(ctx: Ctx, id: string, allowPublished = false) {
    const row = this.row(id);
    if (row.actor !== ctx.actorId || (!allowPublished && row.contribution)) throw missing();
    this.writeAccess(ctx,row.conversation);
    return row;
  }

  start(ctx: Ctx, args: Fields) {
    const {conversation,intentKey,name,mediaType,size} = args;
    if (typeof conversation !== "string" || typeof intentKey !== "string" || !intentKey || intentKey.length > 128 || typeof name !== "string" || !name.trim() || name.length > 160 || /[\uD800-\uDFFF]/u.test(name) || /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) || typeof mediaType !== "string" || !ATTACHMENT_MEDIA_TYPES.some(type => type === mediaType) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > ATTACHMENT_MAX_BYTES) throw invalid("Choose a supported nonempty file up to 4 MiB");
    this.writeAccess(ctx,conversation);
    this.cleanup();
    const prior = this.sql.exec<{id:string}>("SELECT id FROM attachments WHERE actor=? AND intent=?",ctx.actorId,intentKey).toArray()[0];
    if (prior) {
      const row = this.row(prior.id);
      if (row.conversation !== conversation || row.name !== name || row.mediaType !== mediaType || row.size !== size) throw conflict();
      return {id:row.id,offset:row.offset,size};
    }
    const current = this.sql.exec<{retained:number; pending:number}>("SELECT COALESCE(SUM(size),0) AS retained,COUNT(CASE WHEN actor=? AND contribution IS NULL THEN 1 END) AS pending FROM attachments WHERE owner=?",ctx.actorId,ctx.ownerId).one();
    const day = Math.floor(this.now()/DAY);
    const usage = this.sql.exec<{reserved:number; starts:number}>("SELECT reserved,starts FROM file_usage WHERE owner=? AND day=?",ctx.ownerId,day).toArray()[0];
    const total = this.sql.exec<{retained:number; count:number}>("SELECT COALESCE(SUM(size),0) AS retained,COUNT(*) AS count FROM attachments").one();
    if (current.pending >= 4 || current.retained + size > 128*MiB || total.retained + size > 1024*MiB || total.count >= 8192 || (usage?.reserved ?? 0) + size > 32*MiB || (usage?.starts ?? 0) >= 128) throw quota();
    const id = "att_"+crypto.randomUUID().replaceAll("-","");
    this.sql.exec("INSERT INTO attachments(id,actor,owner,conversation,intent,name,mediaType,size,expires) VALUES(?,?,?,?,?,?,?,?,?)",id,ctx.actorId,ctx.ownerId,conversation,intentKey,name,mediaType,size,this.now()+3_600_000);
    this.sql.exec("INSERT INTO file_usage(owner,day,reserved,starts) VALUES(?,?,?,1) ON CONFLICT(day,owner) DO UPDATE SET reserved=reserved+excluded.reserved,starts=starts+1",ctx.ownerId,day,size);
    return {id,offset:0,size};
  }

  private bytes(id: string, size: number) {
    const result = new Uint8Array(size);
    for (const part of this.sql.exec<{offset:number;bytes:ArrayBuffer}>("SELECT offset,bytes FROM attachment_parts WHERE file=? ORDER BY offset",id)) result.set(new Uint8Array(part.bytes),part.offset);
    return result;
  }

  write(ctx: Ctx, id: string, offset: number, bytes: Uint8Array<ArrayBuffer>) {
    const row = this.staged(ctx,id,true);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= row.size || offset % ATTACHMENT_PART_BYTES || bytes.length !== Math.min(ATTACHMENT_PART_BYTES,row.size-offset)) throw invalid("Invalid file part");
    if (offset < row.offset) {
      const same = this.sql.exec("SELECT 1 FROM attachment_parts WHERE file=? AND offset=? AND bytes=?",id,offset,bytes).toArray().length;
      if (!same) throw conflict();
      return {id,offset:row.offset,size:row.size};
    }
    if (row.contribution || row.offset !== offset) throw conflict();
    this.sql.exec("INSERT INTO attachment_parts(file,offset,bytes) VALUES(?,?,?)",id,offset,bytes);
    const end = offset+bytes.length;
    if (end === row.size) verifyContent(row.mediaType,this.bytes(id,row.size));
    this.sql.exec("UPDATE attachments SET offset=? WHERE id=?",end,id);
    return {id,offset:end,size:row.size};
  }

  upload(ctx: Ctx, args: Fields, data: ArrayBuffer) {
    if (!(data instanceof ArrayBuffer) || args.size !== data.byteLength) throw invalid("File size changed");
    const {id,size,offset:received} = this.start(ctx,args);
    verifyContent(String(args.mediaType),new Uint8Array(data));
    for (let offset=0;offset<size;offset+=ATTACHMENT_PART_BYTES) {
      const part = new Uint8Array(data,offset,Math.min(size-offset,ATTACHMENT_PART_BYTES));
      if (offset >= received) this.sql.exec("INSERT INTO attachment_parts(file,offset,bytes) VALUES(?,?,?)",id,offset,part);
      else if (!this.sql.exec("SELECT 1 FROM attachment_parts WHERE file=? AND offset=? AND bytes=?",id,offset,part).toArray().length) throw conflict();
    }
    if (received !== size) this.sql.exec("UPDATE attachments SET offset=? WHERE id=?",size,id);
    return {id,offset:size,size};
  }

  cancel(ctx: Ctx, id: string) {
    this.sql.exec("DELETE FROM attachments WHERE actor=? AND id=? AND contribution IS NULL",ctx.actorId,id);
    return {id};
  }

  publish(ctx: Ctx, ids: string[], conversation: string, contribution: string) {
    const manifest = ids.map(id => {
      const row = this.staged(ctx,id);
      if (row.conversation !== conversation || row.offset !== row.size) throw missing();
      const expiresAt = this.now() + 90 * DAY;
      this.sql.exec("UPDATE attachments SET contribution=?,expires=? WHERE id=?", contribution, expiresAt, id);
      return {id,name:row.name,mediaType:row.mediaType,size:row.size,expiresAt};
    });
    this.sql.exec("UPDATE contributions SET attachment_manifest=? WHERE id=?",JSON.stringify(manifest),contribution);
  }

  private readable(ctx: Ctx, id: string) {
    const row = this.row(id);
    if (!this.sql.exec(`SELECT 1 FROM contributions c JOIN memberships m ON m.conversation_id=c.conversation_id WHERE c.id=? AND c.removed_at IS NULL AND m.actor_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.conv_seq>=m.history_from_seq`,row.contribution,ctx.actorId).toArray().length) throw missing();
    return {id,name:row.name,mediaType:row.mediaType,size:row.size};
  }

  chargeIngress(ctx: Ctx, bytes: number) {
    const day = Math.floor(this.now()/DAY);
    const charge = Math.max(1024,bytes);
    const sum = this.sql.exec<{n:number}>("SELECT COALESCE(SUM(ingress),0) AS n FROM file_usage WHERE day=?",day).one().n;
    const owner = this.sql.exec<{ingress:number}>("SELECT ingress FROM file_usage WHERE day=? AND owner=?",day,ctx.ownerId).toArray()[0]?.ingress ?? 0;
    if (sum+charge > 512*MiB || owner+charge > 64*MiB) throw quota();
    this.sql.exec("INSERT INTO file_usage(owner,day,ingress) VALUES(?,?,?) ON CONFLICT(day,owner) DO UPDATE SET ingress=ingress+excluded.ingress",ctx.ownerId,day,charge);
  }

  private chargeRead(ctx: Ctx, bytes: number) {
    const day = Math.floor(this.now()/DAY);
    const total = this.sql.exec<{n:number}>("SELECT COALESCE(SUM(reads),0) AS n FROM file_usage WHERE day=?",day).one().n;
    const prior = this.sql.exec<{reads:number}>("SELECT reads FROM file_usage WHERE day=? AND owner=?",day,ctx.ownerId).toArray()[0]?.reads ?? 0;
    const charge = Math.max(bytes,1024);
    if (total+charge > 1024*MiB || prior+charge > 128*MiB) throw quota();
    this.sql.exec("INSERT INTO file_usage(owner,day,reads) VALUES(?,?,?) ON CONFLICT(day,owner) DO UPDATE SET reads=reads+excluded.reads",ctx.ownerId,day,charge);
  }

  download(ctx: Ctx, id: string) {
    const file = this.readable(ctx,id);
    this.chargeRead(ctx,file.size);
    return {...file,bytes:this.bytes(id,file.size).buffer};
  }

  read(ctx: Ctx,id:string,offset:number) {
    const file = this.readable(ctx,id);
    if (!Number.isSafeInteger(offset) || offset<0 || offset>=file.size || offset%ATTACHMENT_PART_BYTES) throw invalid("Invalid file offset");
    const part = this.sql.exec<{bytes:ArrayBuffer}>("SELECT bytes FROM attachment_parts WHERE file=? AND offset=?",id,offset).one().bytes;
    this.chargeRead(ctx,part.byteLength);
    return {...file,offset,data:btoa(String.fromCharCode(...new Uint8Array(part))),next:offset+part.byteLength===file.size?null:offset+part.byteLength};
  }
}

export function decodePart(data: unknown) {
  if (typeof data !== "string" || data.length > ATTACHMENT_PART_BYTES * 4 / 3) throw invalid("Invalid file part encoding");
  try {
    const binary = atob(data);
    if (btoa(binary) === data) return Uint8Array.from(binary, c => c.charCodeAt(0));
  } catch {}
  throw invalid("Invalid file part encoding");
}
