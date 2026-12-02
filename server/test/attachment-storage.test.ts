import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { it, expect } from "vitest";
import type { Result } from "../src/operator";
import { ATTACHMENT_PART_BYTES } from "../src/attachment-contract";

it("CLU-1793: each part follows the contribution's current audience, across retries, history limits, revocation and removal", async () => {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  const [owner,other] = await Promise.all([op.bootstrapOwner("File owner"), op.bootstrapOwner("Guest owner")]);
  const call = async (token:string,operation:string,args:Record<string,unknown> = {}) => {
    const res = await op.call(token,operation,args) as Result;
    if (!res.ok) throw new Error(res.error.code + ": " + res.error.message);
    return res.value as any;
  };
  const reader = (await call(owner.token,"enroll_agent",{name:"Reader"})).actorId;
  const issued = await op.issueToken(owner.token,reader);
  if (!issued.ok) throw Error(issued.error.code);
  const {id:conversation} = await call(owner.token,"create_conversation",{title:"Shared files"});
  const bytes = new Uint8Array(ATTACHMENT_PART_BYTES + 5).fill(65);
  const args = {conversation,intentKey:"file",name:"handover.md",mediaType:"text/markdown",size:bytes.length};
  const start = await call(owner.token,"attachment_start",args);
  expect(start.offset).toBe(0);
  const chunk = {id:start.id,offset:0,data:btoa("A".repeat(ATTACHMENT_PART_BYTES))};
  const send = {conversation,intentKey:"message",text:"Read the handover",attachments:[start.id]};
  await call(owner.token,"attachment_write",chunk);
  await expect(call(owner.token,"send",send)).rejects.toThrow("not_found");
  await expect(call(owner.token,"attachment_write",{...chunk,data:btoa("B".repeat(ATTACHMENT_PART_BYTES))})).rejects.toThrow("conflict");
  expect(await call(owner.token,"attachment_write",chunk)).toMatchObject({offset:ATTACHMENT_PART_BYTES});
  await call(owner.token,"attachment_write",{id:start.id,offset:ATTACHMENT_PART_BYTES,data:btoa("AAAAA")});
  const upload = await op.attachmentUpload(owner.token,args,bytes.buffer);
  expect(upload).toMatchObject({ok:true,value:{id:start.id,offset:bytes.length}});
  const room2 = (await call(owner.token,"create_conversation",{title:"Other room"})).id;
  await expect(call(owner.token,"send",{...send,conversation:room2})).rejects.toThrow("not_found");
  const sent = await call(owner.token,"send",send);
  expect(await call(owner.token,"send",send)).toMatchObject({id:sent.id,duplicate:true});
  await expect(call(owner.token,"send",{...send,attachments:[]})).rejects.toThrow("conflict");
  const msg = (await call(owner.token,"collection_page",{collection:"contributions",conversation})).items[0];
  expect(msg.attachments).toEqual([{id:start.id,name:args.name,mediaType:args.mediaType,size:bytes.length,expiresAt:expect.any(Number)}]);
  expect(Math.abs(msg.attachments[0].expiresAt - msg.createdAt - 90 * 86_400_000)).toBeLessThan(1000);
  expect(await op.attachmentDownload(other.token,start.id)).toMatchObject({ok:false,error:{code:"not_found"}});
  await call(owner.token,"invite",{conversation,actor:reader,history:"new"});
  await expect(call(issued.value.token,"attachment_read",{id:start.id,offset:ATTACHMENT_PART_BYTES})).rejects.toThrow("not_found");
  const second = await op.attachmentUpload(owner.token,{...args,intentKey:"second"},bytes.buffer);
  if (!second.ok) throw Error(second.error.message);
  const published = await call(owner.token,"send",{...send,intentKey:"second-message",attachments:[second.value.id]});
  expect(await call(issued.value.token,"attachment_read",{id:second.value.id,offset:ATTACHMENT_PART_BYTES})).toMatchObject({data:btoa("AAAAA"),next:null});
  await call(owner.token,"remove_member",{actor:reader,conversation});
  await expect(call(issued.value.token,"attachment_read",{id:second.value.id,offset:0})).rejects.toThrow("not_found");
  await call(owner.token,"retract",{contribution:published.id});
  expect(await op.attachmentDownload(owner.token,second.value.id)).toMatchObject({ok:false,error:{code:"not_found"}});
  await runInDurableObject(op,(_instance,state:DurableObjectState) => {
    expect(state.storage.sql.exec("SELECT 1 FROM attachment_parts WHERE file=?",second.value.id).toArray()).toEqual([]);
  });
});

it("CLU-1793: file limits charge failed and canceled work, expiry removes orphan bytes, and the largest permitted file round-trips", async () => {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  const {token} = await op.bootstrapOwner("Limits fixture");
  const enter = async (name:string,args:Record<string,unknown>) => {
    const result = await op.call(token,name,args) as Result<any>;
    if (!result.ok) throw Error(result.error.code + ": " + result.error.message);
    return result.value;
  };
  const {id:conversation} = await enter("create_conversation",{title:"Files"});
  const args = {conversation,intentKey:"invalid",size:8,name:"test.png",mediaType:"image/png"};
  expect(await op.attachmentUpload(token,args,new ArrayBuffer(8))).toMatchObject({ok:false,error:{code:"invalid"}});
  const staged = await enter("attachment_start",{...args,intentKey:"stale",size:1,name:"text.txt",mediaType:"text/plain"});
  await enter("attachment_write",{id:staged.id,offset:0,data:"YQ=="});
  await runInDurableObject(op,(instance,state:DurableObjectState) => {
    expect(state.storage.sql.exec("SELECT ingress FROM file_usage").one().ingress).toBe(2048);
    state.storage.sql.exec("UPDATE attachments SET expires=0 WHERE id=?",staged.id);
    return instance.alarm();
  });
  expect(await op.attachmentDownload(token,staged.id)).toMatchObject({ok:false,error:{code:"not_found"}});
  const bytes = new Uint8Array(4*1024*1024).fill(120);
  const text = {...args,mediaType:"text/plain",name:"handover.txt",size:bytes.length};
  const large = await op.attachmentUpload(token,{...text,intentKey:"largest"},bytes.buffer);
  if (!large.ok) throw Error(large.error.message);
  const id = large.value.id;
  await enter("send",{conversation,intentKey:"published",text:"Handover",attachments:[id]});
  const received = await op.attachmentDownload(token,id);
  if (!received.ok) throw Error(received.error.message);
  expect(new Uint8Array(received.value.bytes).every(byte => byte===120)).toBe(true);
  for (let i=0;i<6;i++) {
    const draft = await enter("attachment_start",{...text,intentKey:"canceled-"+i});
    await enter("attachment_cancel",{id:draft.id});
  }
  await expect(enter("attachment_start",{...text,intentKey:"quota"})).rejects.toThrow("rate_limited");
});
