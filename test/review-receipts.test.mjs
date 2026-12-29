import test from 'node:test';
import assert from 'node:assert/strict';
import { createPulseWatermarks } from '../src/mobile-bridge/lib/proactive-watermark.mjs';
import { createStage4ProactivePulse } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { followThrough, canRestoreDecision } from '../src/mobile-bridge/lib/review-receipts.mjs';

test('source receipt distinguishes no read, empty snapshot, unchanged, failed, grant and recovery', async () => {
  const ledger = {};
  let allowed = true, fails = false;
  const readers = { workspace:{ allowed:()=>allowed, readCursor(){ if(fails) throw Error('private'); return {token:'current',items:{}}; },readDelta(){return [];} } };
  const w=createPulseWatermarks({readers,ledger});
  const tick = n => w.poll(new Date(1700000000000+n),new Set(['workspace']));
  assert.deepEqual(w.receipts(),[]);
  await tick(1);
  assert.match(w.receipts()[0].reason,/空|暂无/);
  await tick(2);
  const good=w.receipts()[0];
  assert.equal(good.state,'checked');
  assert.match(good.reason,/无变化/);
  fails=true;
  await tick(3);
  assert.equal(w.receipts()[0].state,'failed');
  assert.equal(w.receipts()[0].lastSuccessAt,good.checkedAt);
  assert.ok(!JSON.stringify(w.receipts()).includes('private'));
  allowed=false;
  await tick(4);
  assert.equal(w.receipts()[0].state,'skipped');
  assert.match(w.receipts()[0].reason,/授权/);
  assert.deepEqual(createPulseWatermarks({readers,ledger:structuredClone(ledger)}).receipts(),w.receipts());
});
test('manual check only reads one source, never invokes a wake, and respects disabled cadence',async()=>{
  const calls=[];
  const reader=id=>({readCursor(){calls.push(id);return id;},readDelta(){throw Error('unexpected');}});
  let cadence='normal';
  const p=createStage4ProactivePulse({ledger:{},readers:{flomo:reader('flomo'),dida:reader('dida')},readSettings:()=>({cadence}),save:()=>{}});
  assert.equal((await p.retrySource('unknown')).ok,false);
  assert.equal((await p.retrySource('flomo')).ok,true);
  cadence='off';
  assert.equal((await p.retrySource('dida')).ok,false);
  assert.deepEqual(calls,['flomo']);
});
test('reversed replies stay with original subject across restart, revision and scope changes',()=>{
  const m=(id,role,text,more={})=>({id,role,text,createdAt:new Date(1700000000000+Number(id)).toISOString(),...more});
  const card=(id,key,revision=1)=>m(id,'assistant','问题'+key,{advisorItem:{id:key,revision,disposition:'decision'}});
  const messages=[card('1','a'),card('2','b'),m('3','user','决定甲',{replyToMessageId:'1'}),m('4','user','决定乙',{replyToMessageId:'2'}),m('5','assistant','先做乙',{replyToMessageId:'2'}),m('6','assistant','后做甲',{replyToMessageId:'1'}),card('7','a',2),{...card('8','a'),privacyScope:'google_isolated'}];
  const lookup=(id,scope)=>({id,status:'open',revision:id==='a'&&scope==='local'?2:1,followUpState:id==='b'?'paused':'waiting_event'});
  const args={messages:JSON.parse(JSON.stringify(messages)),lookup,subject:(scope,id)=>scope+'-'+id};
  const rows=followThrough(args);
  assert.equal(rows.find(x=>x.sourceMessageId==='1').result,'后做甲');
  assert.equal(rows.find(x=>x.sourceMessageId==='2').result,'先做乙');
  assert.match(rows.find(x=>x.sourceMessageId==='2').next,/暂停/);
  assert.equal(rows.find(x=>x.sourceMessageId==='7').decision,'决定甲');
  assert.ok(!rows.some(x=>x.scope==='google_isolated' && x.decision));
  assert.ok(rows.every(x=>!x.status.includes('完成')));
  const open=lookup('a','local');
  assert.equal(canRestoreDecision(messages[0],open,messages),false);
  assert.equal(canRestoreDecision(messages[6],open,messages),true);
  assert.equal(canRestoreDecision(messages[6],{...open,dueAt:'2020-01-01T00:00:00Z'},messages),false);
});

import { trackingPreview } from '../src/mobile-bridge/lib/tracking-preview.mjs';
import { TrackingItemsStore } from '../src/mobile-bridge/lib/tracking-items.mjs';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('compact index preserves last item, original time, ambiguity, privacy and all business fields',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dot-follow-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const file=join(dir,'ledger.json');
  const store=new TrackingItemsStore(file);
  const now=new Date();
  for(let i=0;i<100;i++) store.upsert({id:'i'+i,kind:'watch',content:'等同名会议回信',sourceRef:'project'+i,dueText:'下周再看'},{now});
  store.upsert({id:'i0',note:'补充说明'},{now:new Date(+now+1000)});
  store.upsert({id:'private',kind:'watch',content:'private'},{scope:'google_isolated',now});
  store.markDone('i2',{now});
  const rows=new TrackingItemsStore(file).list();
  const view=trackingPreview(rows,'local');
  assert.equal(view.rows.length,99);
  const read=id=>Object.fromEntries(view.columns.map((k,n)=>[k,view.rows.find(row=>row[0]===id)[n]]));
  assert.equal(read('i99').sourceRef,'project99');
  assert.equal(read('i0').dueTextRecordedAt,now.toISOString());
  assert.equal(read('i0').note,'补充说明');
  for (const item of rows) for (const [key,value] of Object.entries(item)) {
    if (value != null && !['createdAt','updatedAt','status','scope'].includes(key) && !(Array.isArray(value)&&!value.length)) assert.deepEqual(read(item.id)[key],value);
  }
  assert.ok(JSON.stringify(view).length<JSON.stringify(rows).length*0.6);
  assert.ok(!JSON.stringify(view).includes('private'));
  assert.deepEqual(trackingPreview([{id:'other',scope:'google_isolated'}],'local'),[]);
  store.upsert({id:'i0',dueText:'后天',deadlineChanged:true},{now:new Date(+now+2000)});
  assert.equal(store.get('i0').dueTextRecordedAt,new Date(+now+2000).toISOString());
});

import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';

test('paired HTTP retries one source and recovers decision, reply and last success after bridge restart', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dot-receipt-'));
  const config={stateDir:join(dir,'state'),dshHome:join(dir,'dsh'),dotMemoryHome:null,codexHome:null,port:0,
    enableBonjour:false,enableTunnel:false,enableNotifications:false,enableRendezvous:false,
    fetchImpl:async()=>{throw Error('no external access');},proactive:{paidGemini:{}}};
  let server=createDotMobileServer(config);
  let info=await server.start({host:'127.0.0.1'});
  t.after(async()=>{await server.stop();rmSync(dir,{force:true,recursive:true});});
  const request=(route,body)=>fetch('http://127.0.0.1:'+info.port+route,{method:body?'POST':'GET',
    headers:{Authorization:'Bearer '+info.config.bearerToken,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined}).then(r=>r.json());
  const {store}=server;
  const {item}=store.trackingItems.upsert({id:'item-one',content:'确认时间',kind:'question'});
  const createdAt=new Date().toISOString();
  store.state.messages.push(
    {id:'card-one',role:'assistant',text:'什么时候？',createdAt,advisorItem:{id:item.id,revision:item.revision,disposition:'decision'}},
    {id:'choice-one',role:'user',text:'周三，先别发',createdAt,replyToMessageId:'card-one'},
    {id:'response-one',role:'assistant',text:'已记下，未发送',createdAt,replyToMessageId:'card-one',replyToUserMessageId:'choice-one'});
  store.state.rhythm.calendarAuthorized=true;
  store.updateProactiveSettings({cadence:'10m'});
  const first=await request('/api/review/retry',{sourceId:'eventkit'});
  assert.equal(first.ok,true,first.error);
  const source=first.snapshot.reviewSources.find(x=>x.id==='eventkit');
  assert.equal(source.state,'checked');
  assert.equal(first.snapshot.messages.find(x=>x.id==='card-one').advisorItem.canRestore,false);
  assert.equal((await request('/api/review/retry',{sourceId:'unregistered'})).ok,false);
  await server.stop();
  server=createDotMobileServer(config);
  info=await server.start({host:'127.0.0.1'});
  const {snapshot}=await request('/api/bootstrap');
  const decision=snapshot.followThrough.find(x=>x.sourceMessageId==='card-one');
  assert.equal(decision.id,snapshot.messages.find(x=>x.id==='card-one').advisorItem.id);
  assert.equal(decision.result,'已记下，未发送');
  assert.equal(snapshot.reviewSources.find(x=>x.id==='eventkit').lastSuccessAt,source.lastSuccessAt);
});

test('a mirrored deadline keeps the original record time, and an old undated quote stays undated',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dot-quote-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const tracks=new TrackingItemsStore(join(dir,'items.json'));
  const input={content:'约一次碰面',dueText:'明天上午',kind:'meeting'};
  const dueTextRecordedAt='2026-12-20T14:00:00.000Z';
  tracks.upsert({...input,id:'origin',dueTextRecordedAt},{mirrored:true});
  tracks.upsert({...input,id:'old'},{mirrored:true});
  assert.equal(tracks.get('origin').dueTextRecordedAt,dueTextRecordedAt);
  assert.equal(tracks.get('old').dueTextRecordedAt,undefined);
});
