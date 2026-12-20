import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createDotMobileServer} from '../src/mobile-bridge/lib/server.mjs';
import {createMeetingRecovery} from '../src/mobile-bridge/lib/meeting-recovery.mjs';
import {ingestUploadedAttachmentBuffer} from '../src/mobile-bridge/lib/media-inbox.mjs';
import {createTaskPages} from '../src/mobile-bridge/lib/task-page.mjs';
import {offerTaskPage} from '../src/mobile-bridge/lib/task-page-client.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFioAAAAASUVORK5CYII=';
const url='https://example.org';
const open={action:'open',isolated:true,origin:url};
function dir(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-surface-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
function wav() {
  const data=Buffer.alloc(32044);
  data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVEfmt ',8);
  data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);
  data.writeUInt32LE(16000,24);data.writeUInt32LE(32000,28);
  data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(32000,40);
  return data;
}
async function until(get) {
  for (let i=0;i<150;i++) {
    const out=await get();
    if (out) return out;
    await wait(25);
  }
  throw Error('deadline exceeded');
}
async function setup(t) {
  const root=dir(t),stateDir=path.join(root,'state');
  const server=createDotMobileServer({
    stateDir,dshHome:path.join(root,'dsh'),codexHome:path.join(root,'codex'),dotMemoryHome:path.join(root,'memory'),port:0,
    enableBonjour:false,enableTunnel:false,enableRendezvous:false,enableNotifications:false,
    fetchImpl:async()=>{throw Error('network disabled');},dshRunner:async()=>{throw Error('runner disabled');},
  });
  const {port,config}=await server.start({host:'127.0.0.1'});
  t.after(()=>server.stop());
  const token=config.bearerToken;
  async function post(endpoint,body,code=200,extra={}) {
    const r=await fetch('http://127.0.0.1:'+port+'/api/'+endpoint,{method:'POST',
      headers:{'x-forwarded-for':'192.0.2.1','Content-Type':'application/json',Authorization:'Bearer '+token,...extra},
      body:Buffer.isBuffer(body)?body:JSON.stringify(body)});
    const result=await r.json();
    assert.equal(r.status,code,endpoint.split('?')[0]+': '+result.code);
    return result;
  }
  return {stateDir,token,post};
}

test('phone surface is native only, local publishing cannot be forwarded',async t=>{
  const {post,token}=await setup(t);
  await post('task-page/owner',open,403);
  for(const route of ['task-page','meetings']) {
    await post(route,{action:'list'},401,{Authorization:'Bearer bad'});
    await post(route+'?token='+token,{action:'list'},403,{Authorization:''});
    await post(route,{action:'list'},403,{Origin:'https://example.org'});
  }
  assert.deepEqual((await post('task-page',{action:'list'})).pages,[]);
});

test('checkpoint has no control, duplicate input is refused, new claims do not inherit old inputs',t=>{
  let now=1,principal='a';
  const api=createTaskPages({identity:()=>principal,now:()=>now}); t.after(api.stop);
  assert.throws(()=>api.producer({...open,isolated:false}),/invalid_origin/);
  assert.throws(()=>api.producer({...open,origin:url+'/private'}),/invalid_origin/);
  const {id,producer}=api.producer(open);
  const send=(action,extra={})=>api.producer({id,producer,action,...extra});
  const phone=(action,extra={})=>api.mobile({id,action,...extra});
  assert.throws(()=>send('offer',{producer:'other'}),/not_owner/);
  assert.throws(()=>send('checkpoint',{image:png}),/preview_disabled/);
  assert.ok(send('checkpoint',{image:png,share:true}).published);
  assert.equal(send('checkpoint',{image:png,share:true}).published,false);
  assert.equal(phone('preview').image,png);
  assert.throws(()=>phone('claim'),/not_waiting/);
  send('offer');
  assert.throws(()=>phone('preview'));
  const {lease}=phone('claim');
  assert.throws(()=>phone('claim'),/already_claimed/);
  assert.throws(()=>phone('frame'),/claim_required/);
  const poll=send('poll');
  send('poll',{receipt:poll.receipt,generation:poll.generation,frame:png});
  const frameId=phone('frame',{lease}).frame.id;
  assert.throws(()=>phone('navigate',{lease,frameId,url}),/invalid_input/);
  assert.throws(()=>phone('tap',{lease,frameId,x:1,y:0}),/invalid_input/);
  phone('type',{lease,frameId,text:'example'});
  assert.throws(()=>phone('type',{lease,frameId,text:'example'}),/stale_frame/);
  const next=send('poll');
  assert.equal(next.input.text,'example');
  assert.equal(send('poll').input,undefined);
  assert.equal(send('current',{receipt:next.receipt,generation:next.generation}).current,true);
  now+=31000;
  assert.throws(()=>phone('frame',{lease}),/claim_required/);
  const other=phone('claim').lease;
  assert.equal(send('current',{receipt:next.receipt,generation:next.generation}).current,false);
  send('poll',{receipt:next.receipt,generation:next.generation,frame:png});
  assert.equal(phone('frame',{lease:other}).frame,null);
  principal='b';
  assert.deepEqual(phone('list').pages,[]);
  assert.throws(()=>send('poll'),/page_unavailable/);
  const fresh=api.producer(open);
  now+=45001;
  assert.throws(()=>api.producer({...fresh,action:'poll'}),/page_unavailable/);
});

test('desktop adapter and forwarded phone exchange a frame and verify the return on the original target',async t=>{
  const {stateDir,post}=await setup(t);
  const phone=(action,extra={},code)=>post('task-page',{action,...extra},code);
  const calls=[];
  let captures=0;
  const page={targetId:'a',openedBy:'agent',url:async()=>url+'/dashboard',
    cdp:async(method,options)=>{
      if (method==='Page.bringToFront') return;
      assert.equal(method,'Page.captureScreenshot');
      assert.equal(options.format,'jpeg');
      captures++;
      return {data:png};
    },
    evaluate:async fn=>fn.toString().includes('innerWidth')?[200,100]:false,
    mouse:{click:async(x,y)=>calls.push([x,y])}};
  await assert.rejects(offerTaskPage({...page,openedBy:'unknown'},{stateDir,isolated:true,handoff:false}),/isolated/);
  const signal=AbortSignal.timeout(12000);
  const job=offerTaskPage(page,{signal,stateDir,isolated:true,pollMs:150,shareCheckpoint:true,
    whileWorking:async share=>{
      assert.equal((await share()).published,true);
      const {id,status}= (await phone('list')).pages[0];
      assert.equal(status,'working');
      assert.equal((await phone('preview',{id})).image,png);
    },verifyReturn:async()=>false});
  async function simulate(){
    const {id}=await until(async()=>(await phone('list')).pages.find(p=>p.status==='waiting'));
    const {lease}=await phone('claim',{id});
    const frame=()=>until(async()=>(await phone('frame',{id,lease})).frame);
    const frameId=(await frame()).id;
    await phone('tap',{id,lease,frameId,x:.5,y:.25});
    await phone('tap',{id,lease,frameId,x:.5,y:.25},409);
    const fresh=await frame();
    assert.equal(fresh.applied,true);
    await phone('return',{id,lease,frameId:fresh.id});
    await phone('frame',{id,lease},410);
  }
  const [result]=await Promise.all([job,simulate()]);
  assert.equal(result.status,'still_blocked');
  assert.deepEqual(calls,[[100,25]]);
  assert.deepEqual((await phone('list')).pages,[]);
  assert.equal(captures,4);
});

test('save via existing audio upload is private and idempotent, speech recognition is opt-in',async t=>{
  const {post,stateDir}=await setup(t);
  const {attachment}=await post('attachments/upload',wav(),200,{'Content-Type':'audio/wav','X-File-Name':'audio.wav'});
  const fileName=attachment.fileName;
  await post('meetings',{action:'save',fileName:'../'+fileName},400);
  const first=await post('meetings',{action:'save',fileName});
  const second=await post('meetings',{action:'save',fileName,title:'replacement'});
  assert.deepEqual(first,second);
  assert.equal(first.meeting.status,'saved');
  assert.equal((await post('meetings',{action:'list'})).meetings.length,1);
  assert.equal(fs.statSync(path.join(stateDir,'meetings',first.meeting.id+'.json')).mode&0o777,0o600);
});

function fixture(t) {
  const stateDir=dir(t);
  const {fileName}=ingestUploadedAttachmentBuffer({stateDir,bytes:wav(),fileName:'audio.wav',kind:'audio'});
  return {stateDir,fileName};
}
test('failed and repeated transcription requests leave the original intact and never expose worker logs',async t=>{
  const {stateDir,fileName}=fixture(t);
  let count=0;
  const api=createMeetingRecovery({stateDir,transcribe:async file=>{
    assert.deepEqual(fs.readFileSync(file),wav());
    if (!count++) throw Error('sensitive worker stderr');
    return 'meeting transcript';
  }});
  t.after(api.stop);
  const {id}=api.handle({action:'save',fileName,transcribe:true}).meeting;
  const get=()=>api.handle({action:'get',id}).meeting;
  await until(()=>get().status==='needs_retry');
  assert.equal(get().error,'transcription_failed');
  assert.throws(()=>api.handle({action:'transcribe',id}),/retry_required/);
  for (let i=0;i<4;i++) api.handle({action:'retry',id});
  await until(()=>get().status==='ready');
  assert.equal(get().transcript,'meeting transcript');
  assert.equal(count,2);
  assert.equal(api.handle({action:'list'}).meetings[0].transcript,undefined);
});
test('queued or interrupted work resumes once, repeated interruption waits for user retry',async t=>{
  const {stateDir,fileName}=fixture(t);
  const hanging=async (_,signal)=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve('late')));
  const first=createMeetingRecovery({stateDir,transcribe:hanging});
  const {id}=first.handle({action:'save',fileName,transcribe:true}).meeting;
  first.stop();
  for (let n=1;n<=2;n++){
    const app=createMeetingRecovery({stateDir,transcribe:hanging});
    app.start();
    await until(()=>app.handle({action:'get',id}).meeting.status==='transcribing');
    app.stop();
  }
  const app=createMeetingRecovery({stateDir,transcribe:async()=>'restored'});
  t.after(app.stop);app.start();
  const get=()=>app.handle({action:'get',id}).meeting;
  assert.equal(get().status,'needs_retry');
  assert.equal(get().attempts,2);
  app.handle({action:'retry',id});
  await until(()=>get().status==='ready');
  assert.equal(get().transcript,'restored');
});

test('abort revokes preview even during local work, with no handoff on a different origin', async t=>{
  const {stateDir,post}=await setup(t);
  const controller=new AbortController();
  const active=async()=> (await post('task-page',{action:'list'})).pages;
  const page={targetId:'a',openedBy:'agent',url:async()=>url,
    cdp:async()=>({data:png}),evaluate:async()=>false};
  await assert.rejects(offerTaskPage(page,{
    stateDir,isolated:true,signal:controller.signal,shareCheckpoint:true,verifyReturn:async()=>true,
    whileWorking:async share=>{
      await share();
      assert.equal((await active()).length,1);
      controller.abort();
      await until(async()=>(await active()).length===0);
    },
  }),{name:'AbortError'});
  await assert.rejects(offerTaskPage(page,{
    stateDir,isolated:true,verifyReturn:async()=>true,
    whileWorking:async()=>{page.url=async()=>'https://elsewhere.invalid';},
  }),/page_changed/);
  assert.deepEqual(await active(),[]);
});

test('release and explicit cancellation discard pending input and reject later use',t=>{
  const api=createTaskPages({identity:()=>1}); t.after(api.stop);
  const {id,producer}=api.producer(open);
  const send=(action,extra={})=>api.producer({id,producer,action,...extra});
  const phone=(action,extra={})=>api.mobile({id,action,...extra});
  send('offer');
  const {lease}=phone('claim');
  const first=send('poll');
  send('poll',{generation:first.generation,receipt:first.receipt,frame:png});
  const frameId=phone('frame',{lease}).frame.id;
  phone('tap',{lease,frameId,x:0.1,y:0.2});
  phone('release',{lease});
  const second=phone('claim');
  assert.equal(send('poll').input.action,'refresh');
  assert.throws(()=>phone('return',{lease,frameId}),/claim_required/);
  phone('cancel',{lease:second.lease});
  assert.equal(send('poll').status,'cancelled');
  assert.throws(()=>phone('claim'),/page_ended/);
});

test('meeting journal refuses non-audio, swapped attachments and attachment directory links',t=>{
  const {stateDir,fileName}=fixture(t);
  const api=createMeetingRecovery({stateDir});t.after(api.stop);
  const bad=ingestUploadedAttachmentBuffer({stateDir,bytes:Buffer.alloc(24),fileName:'x.wav',kind:'audio'});
  assert.throws(()=>api.handle({action:'save',fileName:bad.fileName}),/invalid_recording/);
  const storage=path.join(stateDir,'attachments');
  fs.renameSync(storage,path.join(stateDir,'moved'));
  fs.symlinkSync(path.join(stateDir,'moved'),storage);
  assert.throws(()=>api.handle({action:'save',fileName}),/recording_unavailable/);
  assert.deepEqual(api.handle({action:'list'}).meetings,[]);
});

test('an idle page broker does not read pairing state and a failed lookup revokes active pages', t=>{
  let reads=0, offline=false;
  const api=createTaskPages({identity:()=>{
    reads++;
    if (offline) throw new Error('pairing unavailable');
    return 'a';
  }});
  t.after(api.stop);
  assert.deepEqual(api.mobile({action:'list'}).pages,[]);
  assert.equal(reads,0);
  const {id,producer}=api.producer(open);
  api.producer({action:'offer',id,producer});
  offline=true;
  assert.deepEqual(api.mobile({action:'list'}).pages,[]);
  assert.throws(()=>api.producer(open));
  offline=false;
  assert.throws(()=>api.mobile({action:'claim',id}),/page_unavailable/);
});

test('a malformed meeting row does not suppress restart of other queued recordings',async t=>{
  const {stateDir,fileName}=fixture(t);
  const before=createMeetingRecovery({stateDir});
  const {id}=before.handle({action:'save',fileName,transcribe:true}).meeting;
  before.stop();
  const broken='ab111111-1111-1111-1111-aaaaaaaaaaaa';
  const file=path.join(stateDir,'meetings',broken+'.json');
  fs.writeFileSync(file,JSON.stringify({id:broken,fileName:'att-'+broken+'.wav',status:'queued'}));
  const api=createMeetingRecovery({stateDir,transcribe:async()=>'restored'});
  t.after(api.stop);
  api.start();
  assert.deepEqual(api.handle({action:'list'}).meetings.map(m=>m.id),[id]);
  await until(()=>api.handle({action:'get',id}).meeting.status==='ready');
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).status,'queued');
});
