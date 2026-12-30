import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { createStage4ProactivePulse } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import { runLocalChiefWake } from '../src/mobile-bridge/lib/proactive-chief.mjs';
import { createPeerMesh, signPeerRequest } from '../src/mobile-bridge/lib/peer-mesh.mjs';

// Exercise the actual mesh routes and persistence with two local synthetic stores.
// Only the HTTP transport is in memory. No network, model, or notification is started.
const proId = 'peer-000000000001', hubId = 'peer-000000000002', peerToken = 'test-only-peer';
const noNetwork = async () => assert.fail('external I/O is not part of this test');
const all = store => store.trackingItems.list({scope:'local', includeDone:true});
const dueIds = (store, now) => store.trackingItems.dueFollowUps(now).map(item=>item.id).sort();

async function request(mesh, sender, route, body) {
  const url = new URL('/api/peer-node/'+route, 'http://fixture.invalid');
  const method = body === undefined ? 'GET' : 'POST';
  const bytes = Buffer.from(body === undefined ? '' : JSON.stringify(body));
  const headers = signPeerRequest({peerToken, instanceId:sender, method, pathname:url.pathname, bodyBytes:bytes});
  const req = Object.assign(Readable.from(bytes.length ? [bytes] : []), {
    method, headers:Object.fromEntries(Object.entries(headers).map(([key,value])=>[key.toLowerCase(),value])),
  });
  let response;
  await mesh.handlePeerNodeRequest(req, {}, url, {sendJson(_res, status, data){response={status,data};}});
  assert.equal(response?.status, 200, route);
  assert.equal(response.data.ok, true, route);
  return response.data;
}

async function pair(t, count=1, {padding=0, revised=false}={}) {
  const root = mkdtempSync(join(tmpdir(),'dot-peer-resume-'));
  const opened = [];
  t.after(()=>{
    for (const {store} of opened) store.stopWatchingDsh();
    rmSync(root,{recursive:true,force:true});
  });
  function node(instanceId, init) {
    const stateDir = join(root,instanceId), dshHome=join(stateDir,'dsh');
    mkdirSync(dshHome,{recursive:true});
    if (init) writeFileSync(join(stateDir,'peer-mesh.json'),JSON.stringify({instanceId,...init}),{mode:0o600});
    const store = new DotBridgeStore({stateDir,dshHome,fetchImpl:noNetwork,wechatAuthRoot:stateDir,codexHome:null,dotMemoryHome:null});
    const mesh = createPeerMesh({stateDir,store,fetchImpl:noNetwork});
    store.attachPeerMesh(mesh);
    opened.push({store,mesh});
    return {store,mesh};
  }
  const pro = node(proId,{pairedHub:{hubId,peerToken,primaryHubUrl:'http://hub.invalid'}});
  let hub = node(hubId,{peers:[{peerId:proId,peerToken,baseUrl:'http://pro.invalid',online:false}]});
  const start=Date.now(), now=new Date(start+1000);
  const followUpAt = new Date(start-60000).toISOString();
  const later = new Date(start+3600000).toISOString();
  for(let i=0;i<count;i++) pro.store.trackingItems.upsert({id:'track-'+i,content:'Synthetic '+i,followUpAt},{now:new Date(start-120000)});
  if (revised) pro.store.trackingItems.upsert({id:'track-0',content:'Updated fixture',expectedRevision:1},{now:new Date(start-90000)});
  for (let i=0;i<padding;i++) pro.store.trackingItems.upsert({id:'waiting-'+i, content:'Backlog '+i},{now:new Date(start-10000)});
  const snapshot=()=>pro.store.exportLocalPeerBundle().portableContext;
  const old=snapshot();
  if (padding) {
    const active=Array.from({length:count},(_,i)=>'track-'+i);
    assert.equal(all(pro.store).length,padding+count);
    assert.equal(old.trackingItems.length,80);
    assert.deepEqual(old.trackingItems.filter(row=>row.followUpAt).map(row=>row.id).sort(),active);
  }
  const push=(portableContext=snapshot(),goingOffline=false)=>request(hub.mesh,proId,'push',{peerId:proId,goingOffline,portableContext});
  await push(old,true);
  assert.ok(hub.mesh.isActingAsOfflineStandby());
  assert.equal(dueIds(hub.store,now).length,count);
  const pending=async()=> (await request(hub.mesh,proId,'delta?sinceSeq=0')).delta;
  async function wake(replyText) {
    const work=hub.store.trackingItems;
    return work.withDueFollowUps(work.dueFollowUps(now),{scope:'local',now},async claimed=>{
      assert.equal(claimed.length,count);
      return runLocalChiefWake({store:hub.store,dueFollowUps:claimed,events:[],rules:[],now,
        runner:async({sessionId})=>{
          if(!Array.isArray(replyText)) return {ok:true,replyText};
          assert.ok(hub.store.recordChiefWakeResponse(sessionId,{action:'notify',items:replyText}));
          return {ok:true,replyText:''};
        }});
    });
  }
  async function settle() {
    const result=await wake('[[PROACTIVE_SILENT]]');
    assert.equal(result.action,'silent');
    assert.deepEqual(dueIds(hub.store,now),[]);
  }
  const replay=delta=>request(pro.mesh,hubId,'merge-back',{delta});
  const ack=delta=>request(hub.mesh,proId,'delta-ack',{ackSeq:delta.maxSeq,mergeId:delta.mergeId});
  async function mergeBack() {
    const delta=await pending();
    if(delta.hasDelta){
      const receipt=await replay(delta);
      assert.equal(receipt.ackSeq,delta.maxSeq);
      await ack(delta);
    }
    return delta;
  }
  return {pro:pro.store,get mini(){return hub.store;},now,old,push,wake,settle,mergeBack,later,pending,replay,ack,
    restart(legacyItems){
      hub.store.stopWatchingDsh();
      if(legacyItems) writeFileSync(join(root,hubId,'tracking-items.json'),JSON.stringify({
        version:1,updatedAt:legacyItems[0].updatedAt,items:legacyItems,
      }),{mode:0o600});
      hub=node(hubId);
    }};
}

test('six follow-ups settled on an offline Mini stay settled after Pro reconnects and repeats its earlier mirror',async t=>{
  const f=await pair(t,6);
  await f.settle();
  await f.mergeBack();
  await f.push();
  await f.push(f.old);
  assert.deepEqual(dueIds(f.mini,f.now),[],'Pro rearmed already checked Mini items');
  assert.deepEqual(all(f.mini).map(item=>item.checkCount),Array(6).fill(1));
  assert.deepEqual(dueIds(f.pro,f.now),[]);
  assert.deepEqual(all(f.pro).map(item=>item.checkCount),Array(6).fill(1));
});

test('completed notification writes back once to Pro and survives Mini restart before merge',async t=>{
  const f=await pair(t);
  const notice=await f.wake('Synthetic local result');
  assert.equal(notice.action,'notify');
  assert.equal((await f.pending()).hasDelta,false,'no receipt before durable delivery');
  assert.equal(all(f.mini)[0].checkCount,0);
  const receipt=f.mini.trackingItems.recordNotifiedMessages(notice.notifyItems,'fixture-delivery',{
    scope:'local',now:f.now,wakeId:notice.wakeId,
  });
  assert.equal(receipt.ok,true);
  assert.deepEqual(f.mini.trackingItems.get('track-0').notifiedMessageIds,['fixture-delivery']);
  notice.settleFollowUps(); // persisted synthetic receipt, no external delivery
  notice.settleFollowUps();
  assert.equal(all(f.mini)[0].checkCount,1);
  f.restart();
  const delta=await f.mergeBack();
  assert.equal(delta.hasDelta,true,'no tracking settlement recorded in the standby delta');
  assert.doesNotMatch(JSON.stringify(delta),/Synthetic 0|Synthetic local result|followUpLease/);
  assert.deepEqual(dueIds(f.pro,f.now),[]);
  await f.replay(delta);
  await f.replay({...delta,mergeId:delta.mergeId+'-rebundled'});
  assert.equal(all(f.pro)[0].checkCount,1);
  assert.equal(all(f.pro)[0].followUpAt,null);
  assert.equal((await f.mergeBack()).hasDelta,false);
  await f.push();
  assert.deepEqual(dueIds(f.mini,f.now),[]);
});

test('blank model output leaves the overdue item retryable without a settlement receipt',async t=>{
  const f=await pair(t);
  const result=await f.wake('   ');
  assert.equal(result.action,'failed');
  assert.equal(result.error,'empty_follow_up_result');
  assert.equal((await f.pending()).hasDelta,false);
  assert.equal(all(f.mini)[0].checkCount,0);
  assert.deepEqual(dueIds(f.mini,new Date(+f.now+16*60000)),['track-0']);
});

test('a delayed settlement cannot recreate a deleted Pro item or consume a rescheduled occurrence',async t=>{
  const f=await pair(t,2);
  await f.settle();
  assert.equal(f.pro.trackingItems.remove('track-0').ok,true);
  f.pro.trackingItems.upsert({id:'track-1',followUpAt:f.later},{userReschedule:true,now:new Date(+f.now+60000)});
  const delta=await f.mergeBack();
  assert.equal(delta.hasDelta,true);
  assert.deepEqual(all(f.pro).map(item=>[item.id,item.followUpAt,item.checkCount]),[['track-1',f.later,0]]);
  await f.push();
  assert.deepEqual(dueIds(f.mini,f.now),[]);
  assert.deepEqual(dueIds(f.mini,new Date(f.later)),['track-1']);
});

test('a fresh Pro mirror explicitly clears a consumed occurrence and carries its check budget',async t=>{
  const f=await pair(t);
  const tracks=f.pro.trackingItems;
  await tracks.withDueFollowUps(tracks.dueFollowUps(f.now),{now:f.now},async()=>({action:'silent'}));
  await f.push();
  assert.deepEqual(dueIds(f.mini,f.now),[]);
  assert.equal(all(f.mini)[0].checkCount,1);
  await f.push(f.old);
  assert.deepEqual(dueIds(f.mini,f.now),[]);
});

test('a subsequent explicit Pro reschedule remains actionable after an offline check',async t=>{
  const f=await pair(t);
  await f.settle();
  await f.mergeBack();
  f.pro.trackingItems.upsert({id:'track-0',followUpAt:f.later},{userReschedule:true,now:new Date(+f.now+60000)});
  await f.push();
  assert.deepEqual(dueIds(f.mini,f.now),[]);
  assert.deepEqual(dueIds(f.mini,new Date(f.later)),['track-0']);
});

test('a legacy Pro accepting a delta without applying it cannot re-arm that same settled time',async t=>{
  const f=await pair(t);
  await f.settle();
  // An older node can acknowledge the envelope but still echo the previous
  // schedule. A missing counter must not silently reset the Mini's check budget.
  const delta=await f.pending();
  assert.equal(delta.hasDelta,true);
  await f.ack(delta); // old peer does not implement tracking receipts
  const legacy=structuredClone(f.old);
  delete legacy.trackingItems[0].checkCount;
  legacy.trackingItems[0].updatedAt=new Date(+f.now+60000).toISOString();
  await f.push(legacy);
  f.restart();
  assert.deepEqual(dueIds(f.mini,new Date(+f.now+120000)),[]);
  assert.equal(all(f.mini)[0].checkCount,1);
  legacy.trackingItems[0].followUpAt=f.later;
  legacy.trackingItems[0].updatedAt=new Date(+f.now+120000).toISOString();
  await f.push(legacy);
  assert.deepEqual(dueIds(f.mini,new Date(f.later)),['track-0']);
});

test('a Google-isolated settlement does not cross peers or consume a local item of the same id',async t=>{
  const f=await pair(t);
  const tracks=f.mini.trackingItems;
  const scope='google_isolated';
  tracks.upsert({id:'track-0',content:'synthetic isolated',followUpAt:f.old.trackingItems[0].followUpAt},{scope,now:f.now});
  const due=tracks.dueFollowUps(f.now,{scope});
  assert.equal(due.length,1);
  await tracks.withDueFollowUps(due,{scope,now:f.now},async()=>({action:'silent'}));
  assert.equal(tracks.dueFollowUps(f.now,{scope}).length,0);
  assert.equal((await f.pending()).hasDelta,false);
  assert.deepEqual(dueIds(f.mini,f.now),['track-0']);
  assert.deepEqual(dueIds(f.pro,f.now),['track-0']);
});

test('upgrading a previously mirrored Mini tolerates arrival-time drift for the same unchanged slot',async t=>{
  const f=await pair(t);
  // Preload a 0.45.25 disk record, before per-item revisions existed.
  // That bridge persisted the receiving machine's time, not the source time.
  const {id,content,followUpAt,updatedAt}=f.old.trackingItems[0];
  const arrived=new Date(Date.parse(updatedAt)+120000).toISOString();
  f.restart([{id,content,followUpAt,createdAt:arrived,updatedAt:arrived,kind:'todo',
    scope:'local',status:'open',checkCount:0}]);
  assert.equal(f.mini.trackingItems.get(id).updatedAt,arrived);
  assert.equal(f.mini.trackingItems.get(id).revision,1);
  await f.push(f.old,true);
  await f.settle();
  const delta=await f.mergeBack();
  assert.equal(delta.hasDelta,true);
  assert.deepEqual(dueIds(f.pro,f.now),[]);
  assert.equal(all(f.pro)[0].checkCount,1);
});

test('a mixed wake only settles the silent and durably accepted items, never failed, stale or omitted siblings',async t=>{
  const f=await pair(t,5);
  const tracking=f.mini.trackingItems;
  const calls=[], receipts=[];
  const notify=id=>({id,revision:1,action:'notify',disposition:'brief',title:'合成巡检',summary:'合成检查已完成'});
  const rows=[{id:'track-0',revision:1,action:'silent'},notify('track-1'),notify('track-2'),
    {...notify('track-3'),revision:99}]; // track-4 omitted
  const quietHour=(hours)=>String((f.now.getHours()+hours)%24).padStart(2,'0')+':00';
  const pulse=createStage4ProactivePulse({
    ledger:{},readers:{},clock:()=>f.now,
    readSettings:()=>({cadence:'10m',quietHours:{start:quietHour(3),end:quietHour(4)}}),
    readDueFollowUps:(scope,now)=>tracking.dueFollowUps(now,{scope}),
    runLocalWake:()=>f.wake(rows),
    validateDeliveryItems:({notifyItems,privacyScope,wakeId})=>tracking.validateNotifyItems(notifyItems,{scope:privacyScope,wakeId}),
    deliverProactiveMessage:async message=>{
      calls.push(message.advisorItem.id);
      return message.advisorItem.id==='track-1'?{ok:true,messageId:'synthetic-receipt'}:{ok:false};
    },
    onProactiveMessageDelivered:({notifyItems,messageId,privacyScope,wakeId,now})=>{
      receipts.push(tracking.recordNotifiedMessages(notifyItems,messageId,{scope:privacyScope,wakeId,now}));
    },
  });
  await pulse.tick({now:f.now,force:true});
  assert.deepEqual(calls,['track-1','track-2']);
  assert.deepEqual(receipts.map(r=>r.linkedIds),[['track-1']]);
  const checked=store=>all(store).filter(item=>item.checkCount===1&&item.followUpAt===null).map(item=>item.id).sort();
  assert.deepEqual(checked(f.mini),['track-0','track-1']);
  const afterLease=new Date(+f.now+16*60000);
  assert.deepEqual(dueIds(f.mini,afterLease),['track-2','track-3','track-4']);
  const delta=await f.mergeBack();
  assert.equal(delta.hasDelta,true);
  assert.doesNotMatch(JSON.stringify(delta),/合成巡检|合成检查|Synthetic [0-4]|followUpLease/);
  assert.deepEqual(checked(f.pro),['track-0','track-1']);
  await f.push();
  await f.push(f.old);
  for (const store of [f.mini,f.pro]){
    assert.deepEqual(checked(store),['track-0','track-1']);
    assert.deepEqual(dueIds(store,afterLease),['track-2','track-3','track-4']);
  }
});

test('all eight scheduled entries beyond the first 80 waiting entries reach Mini and settle once',async t=>{
  const f=await pair(t,8,{padding:88});
  assert.equal(all(f.mini).length,80);
  await f.settle();
  await f.mergeBack();
  assert.deepEqual(dueIds(f.pro,f.now),[]);
  assert.equal(all(f.pro).filter(item=>item.checkCount===1).length,8);
  assert.equal(all(f.pro).filter(item=>item.id.startsWith('waiting-')&&item.checkCount===0).length,88);
  await f.push();
  assert.deepEqual(dueIds(f.mini,f.now),[]);
});

test('a changed Pro revision at the same follow-up time is not consumed by a stale item receipt',async t=>{
  const f=await pair(t,1,{revised:true});
  const id='track-0';
  assert.equal(f.pro.trackingItems.get(id).revision,2);
  assert.equal(f.mini.trackingItems.get(id).revision,2);
  const wake=await f.wake([{id,revision:2,action:'silent'}]);
  assert.equal(wake.items.length,1);
  assert.equal(wake.items[0].advisorItem.revision,2);
  wake.items[0].settleFollowUps();
  assert.equal(f.mini.trackingItems.get(id).checkCount,1);
  f.pro.trackingItems.upsert({id,expectedRevision:2,content:'New facts for the same time'},{now:new Date(+f.now+60000)});
  assert.equal(f.pro.trackingItems.get(id).revision,3);
  const delta=await f.mergeBack();
  assert.equal(delta.hasDelta,true);
  assert.equal(f.pro.trackingItems.get(id).checkCount,0);
  assert.deepEqual(dueIds(f.pro,f.now),[id]);
  await f.push();
  assert.equal(f.mini.trackingItems.get(id).revision,3);
  assert.deepEqual(dueIds(f.mini,new Date(+f.now+120000)),[id]);
});

test('paired inspection allowance survives missing replies and standby restart',async t=>{
  const pairState=await pair(t);
  const a=pairState.pro.inspection, b=pairState.mini.inspection;
  assert.equal(a.summary().role,'primary');
  assert.equal(b.summary().role,'standby');
  assert.equal(a.summary().available+b.summary().available,2);
  a.carry(.86);
  async function exchange(){
    const {balance}=await request(pairState.pro.peerMesh,hubId,'inspection-balance',pairState.mini.inspection.share());
    return pairState.mini.inspection.accept(balance);
  }
  const first=await exchange();
  assert.ok(first.granted>0);
  const left=b.summary().available;
  pairState.restart();
  assert.equal(pairState.mini.inspection.summary().available,left);
  await exchange(); await exchange();
  assert.equal(a.summary().available,.55);
  assert.equal(pairState.mini.inspection.summary().available,.59);
  assert.deepEqual(Object.keys(first).sort(),['day','granted','received','remaining','role','used']);
});
