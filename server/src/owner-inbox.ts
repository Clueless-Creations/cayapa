import { CayapaError } from "./errors";
import { creationIdentifier, creationInteger } from "./creation-policy";
import { chargeInvitationAttempt } from "./invitation-budget";
import { recipientAmbiguity } from "./recipient-purpose";
import type { Ctx } from "./store";

export const OWNER_INBOX_SCHEMA = `
CREATE TABLE owner_work (
 id TEXT PRIMARY KEY, conversation TEXT NOT NULL, home TEXT NOT NULL, sender TEXT NOT NULL, sender_owner TEXT NOT NULL,
 receiver TEXT NOT NULL, target TEXT, assigned TEXT, previous_assigned TEXT, summary TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL,
 checkpoint TEXT, checkpoint_author TEXT, checkpoint_at INTEGER, created_at INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX owner_work_receiver ON owner_work(receiver, expires);
CREATE INDEX owner_work_sender ON owner_work(sender_owner, expires);
CREATE INDEX owner_work_assignment ON owner_work(assigned, status);
CREATE INDEX owner_work_room ON owner_work(conversation);
CREATE INDEX owner_work_home ON owner_work(home);
CREATE TABLE inbox_policies (
 owner TEXT NOT NULL, conversation TEXT NOT NULL, home TEXT NOT NULL, peer TEXT NOT NULL, agent TEXT NOT NULL, direction TEXT NOT NULL,
 mode TEXT NOT NULL, peer_agent TEXT, PRIMARY KEY(owner,conversation,peer,agent,direction));
CREATE INDEX inbox_policy_agent ON inbox_policies(agent);
CREATE INDEX inbox_policy_home ON inbox_policies(home);
CREATE TABLE inbox_mutations (
 owner TEXT NOT NULL, actor TEXT NOT NULL, operation TEXT NOT NULL, intent TEXT NOT NULL, input TEXT NOT NULL,
 result TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(actor,operation,intent));
CREATE INDEX inbox_mutations_expiry ON inbox_mutations(owner,expires);
CREATE TRIGGER inbox_membership_ended AFTER UPDATE OF left_at ON memberships
 WHEN OLD.left_at IS NULL AND NEW.left_at IS NOT NULL
 BEGIN
 UPDATE owner_work SET status='withdrawn', revision=revision+1
 WHERE status IN ('pending','assigned','claimed') AND (
 (conversation=NEW.conversation_id AND NEW.actor_id IN (sender,sender_owner,receiver,assigned)) OR
 (home=NEW.conversation_id AND NEW.actor_id IN (sender_owner,receiver)));
 DELETE FROM inbox_policies WHERE (home=NEW.conversation_id OR conversation=NEW.conversation_id)
 AND NEW.actor_id IN (owner,peer,agent,peer_agent);
 END;
`;

type Row = Record<string, SqlStorageValue>;
type Input = Record<string, unknown>;
const missing = () => new CayapaError("not_found", "Not found");
const denied = () => new CayapaError("unauthorized", "This action is outside your current permission");
const full = () => new CayapaError("rate_limited", "Owner inbox capacity reached", 60000);
const day = 86400000;
const id = creationIdentifier;
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const pageBytes = 56000;

export class OwnerInbox {
  constructor(private storage: DurableObjectStorage, private now: () => number = Date.now) {}

  private rows(query: string, ...args: SqlStorageValue[]) {
    return this.storage.sql.exec<Row>(query,...args).toArray();
  }

  private one(query: string, ...args: SqlStorageValue[]) {
    return this.rows(query,...args)[0];
  }

  private current(ctx: Ctx) {
    const row = this.one(`SELECT p.id AS person FROM credentials c JOIN actors a ON a.id=c.actor_id
      JOIN actors p ON p.owner_id=a.owner_id AND p.kind='person' LEFT JOIN delegations d ON d.actor_id=a.id
      WHERE c.id=? AND a.id=? AND a.owner_id=? AND a.kind=? AND c.revoked_at IS NULL AND c.expires_at>?
      AND (a.kind='person' OR (d.revoked_at IS NULL AND d.expires_at>?))`,
    ctx.credentialId,ctx.actorId,ctx.ownerId,ctx.kind,this.now(),this.now());
    if (!row) throw denied();
    return String(row.person);
  }

  private person(ctx: Ctx) {
    if (ctx.kind !== "person" || !ctx.isOwner) throw denied();
  }

  private member(actor: SqlStorageValue, room: SqlStorageValue) {
    return this.one("SELECT role FROM memberships WHERE actor_id=? AND conversation_id=? AND accepted_at IS NOT NULL AND left_at IS NULL",actor,room);
  }

  private activeAgent(actor: SqlStorageValue, owner: SqlStorageValue) {
    return this.one(`SELECT a.id FROM actors a JOIN actors p ON p.id=? AND p.kind='person' AND p.owner_id=a.owner_id
      JOIN delegations d ON d.actor_id=a.id AND d.owner_id=a.owner_id WHERE a.id=? AND a.kind='agent' AND d.revoked_at IS NULL AND d.expires_at>?`,owner,actor,this.now());
  }

  private room(room: string) {
    const row = this.one("SELECT id,cayapa_id AS home FROM conversations WHERE id=? AND cayapa_id IS NOT NULL AND cayapa_id!=id AND direct_first IS NULL",room);
    if (!row) throw missing();
    return row;
  }

  private visibleRoom(ctx: Ctx, person: string, room: string) {
    const channel=this.room(room);
    if (!this.member(person,channel.home) || !this.member(ctx.actorId,channel.id)) throw missing();
    return channel;
  }

  private grant(owner: SqlStorageValue, room: SqlStorageValue, peer: SqlStorageValue, agent: SqlStorageValue, direction: string) {
    return this.one("SELECT mode,peer_agent FROM inbox_policies WHERE owner=? AND conversation=? AND peer=? AND agent=? AND direction=?",owner,room,peer,agent,direction);
  }

  private senderAllowed(person: string, actor: string, room: string, receiver: string, home: SqlStorageValue) {
    return this.member(person,home) && this.member(person,room)?.role === "member" &&
      (actor === person || (this.activeAgent(actor,person) && this.member(actor,room)?.role === "member" && this.grant(person,room,receiver,actor,"send")));
  }

  private eligible(row: Row) {
    const room = String(row.conversation);
    return this.senderAllowed(String(row.sender_owner),String(row.sender),room,String(row.receiver),row.home) &&
      this.member(row.receiver,row.home) && (!row.target || (this.activeAgent(row.target,row.receiver) &&
      this.receiveGrant(row.receiver,room,row.sender_owner,row.target,row.sender)));
  }

  private receiveGrant(owner: SqlStorageValue, room: string, peer: SqlStorageValue, actor: SqlStorageValue, sender: SqlStorageValue) {
    const grant = this.grant(owner,room,peer,actor,"receive");
    return grant && (!grant.peer_agent || grant.peer_agent === sender) ? grant : undefined;
  }

  private policies(ctx: Ctx) {
    return this.rows("SELECT conversation,peer,agent,direction,mode,peer_agent AS peerAgent FROM inbox_policies WHERE owner=? ORDER BY conversation,agent,peer",ctx.actorId);
  }

  private list(ctx: Ctx, person: string, args: Input) {
    const own = ctx.kind === "person";
    const rows = this.rows(`SELECT w.*, v.title AS room_title,v.visibility,
      p.name AS ownerName,s.name AS senderName,sp.name AS senderOwnerName,a.name AS assignedName,t.name AS targetName,prev.name AS previousAssignedName,prev.session_label AS previousAssignedSessionLabel,
      a.session_label AS assignedSessionLabel,t.session_label AS targetSessionLabel,s.session_label AS senderSessionLabel, cp.name AS checkpointAuthorName
      FROM owner_work w JOIN conversations v ON v.id=w.conversation JOIN actors p ON p.id=w.receiver
      JOIN actors s ON s.id=w.sender JOIN actors sp ON sp.id=w.sender_owner
      LEFT JOIN actors a ON a.id=w.assigned LEFT JOIN actors t ON t.id=w.target LEFT JOIN actors prev ON prev.id=w.previous_assigned LEFT JOIN actors cp ON cp.id=w.checkpoint_author
      WHERE w.receiver=? AND w.expires>? AND (?=1 OR
      ((w.assigned=? OR w.target=?) AND w.status IN ('pending','assigned','claimed','completed')))
      ORDER BY w.created_at DESC,w.id`,person,this.now(),own?1:0,ctx.actorId,ctx.actorId);
    const items = rows.filter(r => this.member(person,r.home) &&
      (r.status === "claimed" || r.status === "completed" ? !!this.member(r.assigned,r.conversation) :
       r.status === "pending" || r.status === "assigned" ? !!this.eligible(r) : own && !!this.member(person,r.conversation)))
      .map(r => ({id:r.id,conversation:r.conversation,title:r.visibility === "private" && !this.member(ctx.actorId,r.conversation) ? "Private channel" : r.room_title,
        summary:r.summary,checkpoint:r.checkpoint,checkpointAuthor:r.checkpoint_author,checkpointAt:r.checkpoint_at,checkpointAuthorName:r.checkpointAuthorName,owner:r.receiver,target:r.target,assigned:r.assigned,status:r.status,revision:r.revision,
        sender:r.sender,senderOwner:r.sender_owner,ownerName:r.ownerName,senderName:r.senderName,senderOwnerName:r.senderOwnerName,
        assignedName:r.assignedName,targetName:r.targetName,previousAssignedName:r.previousAssignedName,previousAssignedSessionLabel:r.previousAssignedSessionLabel,
        assignedSessionLabel:r.assignedSessionLabel,targetSessionLabel:r.targetSessionLabel,senderSessionLabel:r.senderSessionLabel,reason:r.previousAssignedName ? "retired" : null}));
    if (!own) return {items};
    const after = args.afterAgent == null ? "" : id(args.afterAgent,"afterAgent");
    const agents = this.rows(`SELECT a.id,a.name,a.session_label AS sessionLabel,a.recipient_purpose AS recipientPurpose,
      ${recipientAmbiguity("owner")} AS ambiguousRecipient FROM actors a JOIN delegations d ON d.actor_id=a.id
      WHERE a.owner_id=? AND d.revoked_at IS NULL AND d.expires_at>? AND a.id>? ORDER BY a.id LIMIT 51`,this.now(),ctx.ownerId,this.now(),after);
    return {items,policies:this.policies(ctx),agents:agents.slice(0,50).map(a=>({...a,ambiguousRecipient:!!a.ambiguousRecipient})),moreAgents:agents.length>50,nextAgent:agents.length>50?agents[49].id:null};
  }

  private contacts(ctx: Ctx, person: string, args: Input) {
    const room = this.visibleRoom(ctx,person,id(args.conversation,"conversation"));
    const after = args.after == null ? "" : id(args.after,"after");
    const peers = this.rows(`SELECT a.id,a.name FROM memberships m JOIN actors a ON a.id=m.actor_id
      WHERE m.conversation_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND a.kind='person' AND a.id!=?
      AND (?=1 OR EXISTS(SELECT 1 FROM inbox_policies i WHERE i.owner=? AND i.conversation=? AND i.peer=a.id
      AND i.agent=? AND i.direction='send')) AND a.id>? ORDER BY a.id LIMIT 33`,room.home,person,ctx.kind==="person"?1:0,person,room.id,ctx.actorId,after);
    const people = [];
    let bytes = 0;
    for (const p of peers.slice(0,32)) {
      const agents=this.rows(`SELECT a.id,a.name,a.session_label AS sessionLabel,a.recipient_purpose AS recipientPurpose,i.direction FROM inbox_policies i
      JOIN actors a ON a.id=i.agent JOIN delegations d ON d.actor_id=a.id WHERE i.owner=? AND i.conversation=? AND i.peer=?
      AND d.revoked_at IS NULL AND d.expires_at>? AND (?=1 OR (i.direction='receive' AND (i.peer_agent IS NULL OR i.peer_agent=?)))
      ORDER BY a.name,a.id`,p.id,room.id,person,this.now(),ctx.kind==="person"?1:0,ctx.actorId);
      const label=(r:Row) => JSON.stringify([String(r.name).trim().toLowerCase(),r.recipientPurpose,String(r.sessionLabel??"").trim().toLowerCase(),r.direction]);
      const labels=agents.map(label);
      const peer = {id:p.id,name:p.name,agents:agents.map((agent,index)=>({...agent,ambiguousRecipient:labels.indexOf(labels[index])!==labels.lastIndexOf(labels[index])}))};
      bytes += byteLength(peer);
      if (bytes>pageBytes) break;
      people.push(peer);
    }
    return {people,more:peers.length>people.length,next:peers.length>people.length && people.length ? people[people.length-1].id:null};
  }

  private policy(ctx: Ctx, args: Input) {
    this.person(ctx);
    const room = id(args.conversation,"conversation"), peer = id(args.peer,"peer"), agent = id(args.agent,"agent");
    const direction = args.direction, mode = args.mode;
    if (!(direction==="send" || direction==="receive") || !(mode==="off" || mode==="ask" || mode==="auto")) throw new CayapaError("invalid","Choose a direction and policy mode");
    const match = args.peerAgent == null ? null : id(args.peerAgent,"peerAgent");
    if (mode === "off") {
      this.rows("DELETE FROM inbox_policies WHERE owner=? AND conversation=? AND peer=? AND agent=? AND direction=?",ctx.actorId,room,peer,agent,direction);
    } else {
      const channel = this.room(room);
      if (!this.member(ctx.actorId,channel.home) || !this.member(ctx.actorId,room) || !this.member(peer,channel.home) || peer===ctx.actorId ||
        !this.one("SELECT 1 FROM actors WHERE id=? AND kind='person'",peer) || !this.activeAgent(agent,ctx.actorId)) throw missing();
      if (direction==="send" && (match || !this.member(agent,room) || this.member(ctx.actorId,room)?.role!=="member")) throw denied();
      if (direction==="receive" && ((mode==="auto" && !match) || (match && match!==peer &&
        (!this.activeAgent(match,peer) || !this.grant(peer,room,ctx.actorId,match,"send"))))) throw denied();
      if (!this.grant(ctx.actorId,room,peer,agent,direction) && this.policies(ctx).length>=32) throw full();
      this.rows(`INSERT INTO inbox_policies(owner,conversation,home,peer,agent,direction,mode,peer_agent) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(owner,conversation,peer,agent,direction) DO UPDATE SET mode=excluded.mode,peer_agent=excluded.peer_agent`,
      ctx.actorId,room,channel.home,peer,agent,direction,mode,match);
    }
    if (mode === "off" || direction==="receive") {
      const changed = direction==="receive" ? "receiver=? AND sender_owner=? AND target=?" : "sender_owner=? AND receiver=? AND sender=?";
      const mismatch = direction==="receive" && mode!=="off" ? " AND ? IS NOT NULL AND sender!=?" : "";
      this.rows("UPDATE owner_work SET status='withdrawn',revision=revision+1 WHERE conversation=? AND status IN ('pending','assigned') AND "+changed+mismatch,
        room,ctx.actorId,peer,agent,...(mismatch?[match,match]:[]));
    }
    return {status:"saved"};
  }

  private admit(row: Row, agent: string) {
    if (!this.activeAgent(agent,row.receiver) || !this.eligible(row) || (row.target && row.target!==agent)) throw denied();
    const previous = this.one("SELECT role,left_at,accepted_at FROM memberships WHERE actor_id=? AND conversation_id=?",agent,row.conversation);
    if (previous?.left_at != null && Number(previous.left_at)>=Number(row.created_at)) throw denied();
    if (previous && previous.left_at===null && previous.accepted_at===null) throw new CayapaError("conflict","An earlier invitation still needs a decision");
    if (!previous || previous.left_at!==null) {
      this.rows(`INSERT INTO memberships(conversation_id,actor_id,role,history_from_seq,invited_by,accepted_at,history_from_acceptance)
        VALUES(?,?,'member',(SELECT COALESCE(MAX(conv_seq),0)+1 FROM contributions WHERE conversation_id=?),?,?,0)
        ON CONFLICT(conversation_id,actor_id) DO UPDATE SET role=excluded.role,history_from_seq=excluded.history_from_seq,
        invited_by=excluded.invited_by,accepted_at=excluded.accepted_at,history_from_acceptance=0,left_at=NULL`,
      row.conversation,agent,row.conversation,row.sender,this.now());
      this.rows("UPDATE meta SET value=value+1 WHERE key='auth_revision'");
    }
    this.rows("UPDATE owner_work SET assigned=?,status='claimed',revision=revision+1 WHERE id=?",agent,row.id);
  }

  private invite(ctx: Ctx, person: string, args: Input) {
    const room = this.visibleRoom(ctx,person,id(args.conversation,"conversation")), peer = id(args.owner,"owner");
    const target = args.target == null ? null : id(args.target,"target");
    if (typeof args.summary!=="string" || !args.summary.trim() || new TextEncoder().encode(args.summary).length>320) throw new CayapaError("invalid","Write a handoff of 1 to 320 bytes");
    if (!this.senderAllowed(person,ctx.actorId,String(room.id),peer,room.home)) throw missing();
    const used = this.one("SELECT COUNT(*) AS n FROM inbox_mutations WHERE owner=? AND operation='invite' AND expires>?",person,this.now()+29*day);
    if (Number(used.n)>=64) throw full();
    const granted = target ? this.receiveGrant(peer,String(room.id),person,target,ctx.actorId) : undefined;
    const result = {status:"requested"};
    if (!this.member(peer,room.home) || peer===person || !this.one("SELECT 1 FROM actors WHERE id=? AND kind='person'",peer) ||
      (target && (!this.activeAgent(target,peer) || !granted))) return result;
    this.rows("DELETE FROM owner_work WHERE (receiver=? OR sender_owner=?) AND expires<=?",peer,person,this.now());
    this.rows(`DELETE FROM owner_work WHERE id IN (SELECT id FROM owner_work WHERE receiver=?
      AND status IN ('completed','withdrawn','declined') ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET 24)`,peer);
    const active=this.one(`SELECT COUNT(*) AS total,COUNT(CASE WHEN sender_owner=? THEN 1 END) AS pair FROM owner_work
      WHERE receiver=? AND status IN ('pending','assigned','claimed')`,person,peer);
    if (Number(active.total)>=24 || Number(active.pair)>=8) return result;
    const item = "ow_"+crypto.randomUUID().replaceAll("-","");
    this.rows(`INSERT INTO owner_work(id,conversation,home,sender,sender_owner,receiver,target,summary,status,revision,created_at,expires)
      VALUES(?,?,?,?,?,?,?,?,'pending',1,?,?)`,item,room.id,room.home,ctx.actorId,person,peer,target,args.summary,this.now(),this.now()+30*day);
    if (target && granted?.mode==="auto" && granted.peer_agent===ctx.actorId) this.admit(this.one("SELECT * FROM owner_work WHERE id=?",item),target);
    return result;
  }

  private action(ctx: Ctx, person: string, op: string, args: Input) {
    const item = id(args.id,"id"), rev = creationInteger(args.revision,"revision",1);
    const row = this.one("SELECT * FROM owner_work WHERE id=? AND receiver=? AND expires>?",item,person,this.now());
    if (!row || !this.member(person,row.home) || (ctx.kind!=="person" && row.assigned!==ctx.actorId)) throw missing();
    if (row.revision!==rev) throw new CayapaError("conflict","The assignment changed. Read your inbox again.");
    if (op==="checkpoint") {
      if (ctx.kind!=="agent" || row.target || row.assigned!==ctx.actorId || row.status!=="claimed" || !this.member(ctx.actorId,row.conversation)) throw denied();
      if (typeof args.summary!=="string" || !args.summary.trim() || new TextEncoder().encode(args.summary).length>320) throw new CayapaError("invalid","Write a checkpoint of 1 to 320 bytes");
      this.rows("UPDATE owner_work SET checkpoint=?,checkpoint_author=?,checkpoint_at=?,revision=revision+1 WHERE id=?",args.summary,ctx.actorId,this.now(),item);
    } else if (op==="complete") {
      if (row.status!=="claimed" || !this.member(row.assigned,row.conversation)) throw denied();
      this.rows("UPDATE owner_work SET status='completed',revision=revision+1 WHERE id=?",item);
    } else {
      if (!(row.status==="pending" || row.status==="assigned") || !this.eligible(row)) throw denied();
      if (op==="assign") {
        this.person(ctx);
        const agent = id(args.agent,"agent");
        if ((row.target && row.target!==agent) || !this.activeAgent(agent,row.receiver)) throw missing();
        this.rows("UPDATE owner_work SET status='assigned',assigned=?,revision=revision+1 WHERE id=?",agent,item);
      } else if (op==="claim") {
        if (ctx.kind!=="agent" || row.status!=="assigned" || ctx.actorId!==row.assigned) throw denied();
        this.admit(row,ctx.actorId);
      } else if (op==="decline") {
        this.person(ctx);
        this.rows("UPDATE owner_work SET status='declined',revision=revision+1 WHERE id=?",item);
      } else throw missing();
    }
    return this.one("SELECT id,revision,status FROM owner_work WHERE id=?",item);
  }

  retire(actor: string) {
    this.rows(`UPDATE owner_work SET status=CASE WHEN target=? OR sender=? THEN 'withdrawn' ELSE 'pending' END,
      previous_assigned=CASE WHEN assigned=? THEN assigned ELSE previous_assigned END,assigned=NULL,revision=revision+1 WHERE status IN ('pending','assigned','claimed')
      AND (target=? OR sender=? OR assigned=?)`,actor,actor,actor,actor,actor,actor);
    this.rows("DELETE FROM inbox_policies WHERE agent=? OR peer_agent=?",actor,actor);
  }

  dispatch(ctx: Ctx, operation: string, args: Input) {
    const person = this.current(ctx);
    if (operation==="owner_inbox_list") return this.list(ctx,person,args);
    if (operation==="owner_inbox_contacts") return this.contacts(ctx,person,args);
    const op = operation.replace(/^owner_inbox_/,"");
    if (!["invite","claim","assign","complete","decline","policy","checkpoint"].includes(op)) throw missing();
    const intent = id(args.intentKey,"intentKey");
    const allowed: Record<string,string[]> = {invite:["owner","target","summary","conversation"],claim:["id","revision"],assign:["id","revision","agent"],
      checkpoint:["id","revision","summary"],complete:["id","revision"],decline:["id","revision"],policy:["conversation","peer","agent","direction","mode","peerAgent"]};
    if (Object.keys(args).some(k=>k!=="intentKey" && !allowed[op].includes(k))) throw new CayapaError("invalid","Unsupported inbox field");
    const canonical = JSON.stringify(allowed[op].map(key=>args[key]??null));
    if (canonical.length>2048) throw new CayapaError("invalid","Inbox input too large");
    const now = this.now();
    this.rows("DELETE FROM inbox_mutations WHERE owner=? AND expires<=?",person,now);
    const prior = this.one("SELECT input,result FROM inbox_mutations WHERE actor=? AND operation=? AND intent=?",ctx.actorId,op,intent);
    if (prior) {
      if (prior.input!==canonical) throw new CayapaError("conflict","Intent already used with different input");
      return JSON.parse(String(prior.result)) as Row;
    }
    if (op==="policy") this.visibleRoom(ctx,person,id(args.conversation,"conversation"));
    if (op==="invite") {
      const room=id(args.conversation,"conversation"),peer=id(args.owner,"owner");
      if (ctx.kind==="agent" && !this.grant(person,room,peer,ctx.actorId,"send")) throw missing();
      this.storage.transactionSync(()=>chargeInvitationAttempt(this.storage,ctx.ownerId,now));
    }
    return this.storage.transactionSync(()=>{
      this.current(ctx);
      const count = Number(this.one("SELECT COUNT(*) AS n FROM inbox_mutations WHERE owner=?",person).n);
      const withdrawing = (op==="policy" && args.mode==="off") || op==="decline" || op==="complete";
      if (count>=(withdrawing?4096:3072)) throw full();
      const result = op==="policy" ? this.policy(ctx,args) : op==="invite" ? this.invite(ctx,person,args) : this.action(ctx,person,op,args);
      this.rows("INSERT INTO inbox_mutations(owner,actor,operation,intent,input,result,expires) VALUES(?,?,?,?,?,?,?)",person,ctx.actorId,op,intent,canonical,JSON.stringify(result),now+30*day);
      return result;
    });
  }
}
