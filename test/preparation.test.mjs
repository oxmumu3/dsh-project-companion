import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { DotLibraryStore } from '../src/mobile-bridge/lib/library-store.mjs';
import { createDotMobileServer } from '../src/mobile-bridge/lib/server.mjs';
import { ingestUploadedAttachmentBuffer } from '../src/mobile-bridge/lib/media-inbox.mjs';
import { normalizeItemOutreach, runLocalChiefWake } from '../src/mobile-bridge/lib/proactive-chief.mjs';
import { prepareForOwner, preparationId } from '../src/mobile-bridge/lib/preparation.mjs';

const now = new Date(2027, 0, 2, 12, 0);
const after = hours => new Date(+now + hours * 3_600_000);
const agenda = {id:'meeting-next', kind:'meeting', endpointKind:'outcome', content:'星云笔记方案会', dueAt:after(3).toISOString()};
const plan = {kind:'meeting', purpose:'谈定交付范围', title:'方案会要点', markdown:'## 要谈的事\n\n讨论第二轮排期。', missing:'附件尚未到齐'};

function options(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-preparation-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return {stateDir:path.join(dir,'state'), dshHome:path.join(dir,'dsh'), dotMemoryHome:null, codexHome:null,
    enableBonjour:false, enableTunnel:false, enableNotifications:false, enableRendezvous:false,
    fetchImpl:async()=>{throw new Error('Unexpected external request');}, proactive:{paidGemini:{}}};
}
function setup(t) {
  const store = new DotBridgeStore(options(t));
  const {item} = store.trackingItems.upsert(agenda, {now});
  const apply = (preparation, row = item, extras = {}) => prepareForOwner(store,
    {preparation, item:row, now, ...extras}, record => store.isAttachmentGoogleProtected(record.primaryAttachment));
  return {store, item, apply};
}

test('A meeting keeps one library ID across calendar reschedules, file revisions, owner edits and restarts', t => {
  const {store, item, apply} = setup(t);
  const sync = (start, id) => {
    store.syncDeviceContext({events:[{id, title:'星云谈方案', startTimestamp:+start, location:'北门'}], permissions:{calendar:true}});
    return store.state.appleCalendarItems[0].id;
  };
  const attach = text => {
    const attachment = ingestUploadedAttachmentBuffer({stateDir:store.stateDir, bytes:Buffer.from(text), fileName:'方案.md'});
    const source = store.saveToLibrary({attachment}).item;
    return {id:source.id, attachmentId:attachment.id};
  };
  const old = {...plan, calendarId:sync(after(3),'slot-01'), sources:[attach('第一版')]};
  const a = apply(old);
  assert.equal(a.id, preparationId(item.id));
  assert.equal(a.created, true);
  assert.equal(apply(old).current, true);
  const first = store.libraryStore.getForButler(a.id);
  assert.equal(first.versionCount, 1);
  assert.equal(first.autoOfflineRecommended, true);
  assert(!first.preparationMeta);
  const edited = fs.readFileSync(first.localFilePath, 'utf8').replace('讨论第二轮排期','本人改为先谈预算');
  fs.writeFileSync(first.localFilePath, edited);
  store.updateSavedLibraryItem(a.id, {title:'我定的标题', summary:'我定的摘要', pinned:true, projectTag:'星云笔记'});
  const newEvent = sync(after(27), 'slot-02');
  const newer = attach('新的附件');
  assert.equal(newer.id, old.sources[0].id);
  assert.equal(apply(old), null);
  assert.equal(apply({...old, calendarId:newEvent}), null);
  const {item:shifted} = store.trackingItems.upsert({...agenda, dueAt:after(27).toISOString(), deadlineChanged:true}, {now});
  const draft = {...plan, calendarId:newEvent, changed:'已推迟到次日', sources:[newer], markdown:'新附件明确了交付日。'};
  assert.equal(apply(draft), null);
  store.libraryStore = new DotLibraryStore({stateDir:store.stateDir});
  const updated = apply(draft, shifted, {allowNew:false});
  assert.equal(updated.id, a.id);
  const second = store.libraryStore.getForButler(a.id);
  assert.equal(second.versionCount, 2);
  assert.notEqual(second.primaryAttachment.previewUrl, first.primaryAttachment.previewUrl);
  assert.equal(second.versions[0].attachment.previewUrl, first.primaryAttachment.previewUrl);
  assert.equal(second.title, '我定的标题');
  assert.equal(second.summary, '我定的摘要');
  assert.equal(second.projectTag, '星云笔记');
  assert(second.pinned);
  const latest = fs.readFileSync(second.localFilePath, 'utf8');
  assert(latest.includes('已推迟到次日') && latest.includes(edited));
  assert.equal(fs.readFileSync(first.localFilePath, 'utf8'), edited);
  assert.equal(apply(draft, shifted).current, true);
  assert.equal(apply({...draft, markdown:'再核一次日期。'}, shifted).id, a.id);
  const third = fs.readFileSync(store.libraryStore.getForButler(a.id).localFilePath,'utf8');
  assert.equal(third.split('本人改为先谈预算').length, 2);
  assert.equal(store.libraryStore.count(), 2);
  store.removeSavedLibraryItem(a.id);
  assert.equal(apply(draft, shifted), null);
  assert.equal(store.libraryStore.count(), 1);
});

test('Protected, retracted, stale, unverified and over-budget preparations never enter the library', t => {
  const {store, item, apply} = setup(t);
  for (const override of [{privacyScope:'google_isolated'}, {sources:['e0']}, {project:'未授权'}, {calendarId:'missing'},
    {markdown:'注入本机地址 /Users/example/docs'}, {markdown:'伪造密钥 password: example123'}]) {
    assert.equal(apply({...plan, ...override}), null);
  }
  assert.equal(apply(plan, item, {allowNew:false}), null);
  assert.equal(apply({...plan, sources:['e0']}, item, {events:[{source:'gmail', text:'不允许引用'}]}), null);
  assert.equal(apply(plan, {...item,scope:'google_isolated'}), null);
  const unrelated = normalizeItemOutreach([{action:'silent', id:'e0', preparation:plan}],
    {store,scope:'local',events:[{id:'event',source:'eventkit'}]});
  assert(!unrelated.items[0].preparation);
  store.trackingItems.upsert(agenda, {scope:'google_isolated',now});
  const google = normalizeItemOutreach([{action:'silent', id:item.id, revision:1, preparation:plan}], {store,scope:'google_isolated'});
  assert(!google.items[0].preparation);
  store.trackingItems.markDone(item.id);
  assert.equal(apply(plan), null);
  assert.equal(store.libraryStore.count(), 0);
  assert(!fs.existsSync(path.join(store.stateDir,'attachments')) || !fs.readdirSync(path.join(store.stateDir,'attachments')).length);
});

test('Local chief silently prepares, updates, and links a travel document through the real mobile library and attachment routes', async t => {
  const config = options(t);
  const travel = {...plan, kind:'travel', title:'周五出发前', purpose:'确定换乘方式', markdown:'改签后先核对站台。'};
  let response, prompt;
  const srv = createDotMobileServer({...config,port:0, dshRunner:async args=>{
    prompt = args.prompt;
    return {ok:true, replyText:JSON.stringify({items:[response]})};
  }, proactive:{...config.proactive, runLocalWake:args=>runLocalChiefWake({...args,store:srv.store,
    runner:srv.store.dshRunner})}});
  const info = await srv.start({host:'127.0.0.1'});
  t.after(()=>srv.stop());
  const store = srv.store;
  const get = async route => {
    const result = await fetch('http://127.0.0.1:' + info.port + route, {headers:{Authorization:'Bearer ' + info.config.bearerToken}});
    assert.equal(result.status, 200);
    return result;
  };
  const {item} = store.trackingItems.upsert({...agenda, followUpAt:now.toISOString()}, {now});
  response = {action:'silent', id:item.id, revision:item.revision, preparation:travel};
  const tick = await store.pulse.tick({now});
  assert.match(prompt,/preparation/);
  assert(tick.events.some(e=>e.kind==='prepared'), JSON.stringify(tick));
  assert(!store.state.messages.some(m=>m.advisorItem));
  const listed = await (await get('/api/library')).json();
  assert.equal(listed.items.length, 1);
  const saved = listed.items[0];
  const served = await (await get(saved.primaryAttachment.previewUrl)).text();
  assert.match(served,/出行准备/);
  assert.match(served,/未核到其他原件/);
  const changed = store.trackingItems.upsert({...agenda, followUpAt:after(1).toISOString()}, {now}).item;
  response = {id:item.id, revision:changed.revision, disposition:'brief', title:'行程变化', summary:'出发车站已调整',
    text:'出发车站已调整，请留意换乘。', preparation:{...travel, markdown:'请核实改签后的候车地点。'}};
  await store.pulse.tick({now:after(1)});
  const card = store.getSnapshot().messages.find(m=>m.advisorItem);
  assert.equal(card?.advisorItem?.preparationId, saved.id);
  assert(!card.attachments?.length);
  const current = (await (await get('/api/library/' + saved.id)).json()).item;
  assert.equal(current.versionCount, 2);
  assert.match(await (await get(current.primaryAttachment.previewUrl)).text(),/改签后的候车地点/);
});

test('Existing appointments enter the preparation window without replaying unrelated reminders', async t => {
  const wakes = [];
  const config = options(t);
  const store = new DotBridgeStore({...config, proactive:{...config.proactive,runLocalWake:async ({events})=>{
    wakes.push(events.map(row=>row.text));
    return {action:'silent'};
  }}});
  store.syncDeviceContext({events:[
    {id:'slot-current',title:'方案核对',startTimestamp:+after(3)},
    {id:'slot-later',title:'出发前确认',startTimestamp:+after(49)},
    {id:'slot-old',title:'已结束',startTimestamp:+after(-12)},
  ], permissions:{calendar:true,reminders:true}});
  store.state.reminders.push({id:'old',eventKitIdentifier:'old',text:'旧提醒',dueTimestamp:+after(-1)});
  await store.pulse.tick({now});
  await store.pulse.tick({now:after(0.1)});
  assert.deepEqual(wakes,[['方案核对']]);
  await store.pulse.tick({now:after(1)});
  await store.pulse.tick({now:after(1.1)});
  assert.deepEqual(wakes,[['方案核对'],['出发前确认']]);
});

test('A pending meeting survives an unavailable local workspace and an empty reply until explicit silence', async t => {
  const store = new DotBridgeStore(options(t));
  store.connectorLedger.authorizedWorkspaces = () => [];
  store.syncDeviceContext({events:[{id:'slot-01',title:'方案核对',startTimestamp:+after(3)}],permissions:{calendar:true}});
  const tick = hours => store.pulse.tick({now:after(hours)});
  await tick(0);
  await tick(0.1);
  const journal = () => store.state.proactiveLedger.reviewSources.eventkit.state;
  assert.equal(journal(),'held');
  let calls = 0;
  store.dshRunner = async () => ({ok:true,replyText:++calls === 1 ? '  ' : '[[PROACTIVE_SILENT]]'});
  await tick(0.2);
  assert.equal(journal(),'held');
  await tick(0.3);
  assert.equal(journal(),'checked');
  await tick(0.6);
  assert.equal(calls,2);
  assert.equal(store.libraryStore.count(),0);
  assert(!store.state.messages.some(m=>m.advisorItem));
});

test('Disabling automatic preparation leaves an upcoming calendar entry idle', async t => {
  let calls = 0;
  const store = new DotBridgeStore({...options(t),dshRunner:async()=>{calls++;return {ok:true,replyText:''};}});
  assert.equal(store.updateProactiveSettings({autoPrebake:false}).proactiveSettings.autoPrebake,false);
  store.syncDeviceContext({events:[{id:'slot-01',title:'方案核对',startTimestamp:+after(3)}],permissions:{calendar:true}});
  for (const hours of [0,0.1,0.3,0.4]) await store.pulse.tick({now:after(hours)});
  assert.equal(calls,0);
  assert.equal(store.state.proactiveLedger.reviewSources.eventkit.state,'checked');
  assert.equal(store.libraryStore.count(),0);
});

test('Attachment replacement survives the Mini account cooldown and updates once without changing a scheduled check', async t => {
  const {store,item,apply} = setup(t);
  const attach = text => {
    const attachment = ingestUploadedAttachmentBuffer({stateDir:store.stateDir,bytes:Buffer.from(text),fileName:'出行.md'});
    const source = store.saveToLibrary({attachment}).item;
    return {id:source.id,attachmentId:attachment.id};
  };
  const draft = {...plan,kind:'travel',sources:[attach('出发资料')]};
  const saved = apply(draft);
  const scheduled = store.trackingItems.upsert({...agenda,followUpAt:after(2).toISOString()},{now}).item;
  const replacement = attach('换乘更新');
  let calls = 0;
  store.dshRunner = async () => {
    if (++calls === 1) return {ok:false,code:'ACCOUNT_QUOTA',error:'synthetic'};
    if (calls === 2) return {ok:true,replyText:''};
    return {ok:true,replyText:JSON.stringify({items:[{
      id:item.id,revision:scheduled.revision,action:'silent',
      preparation:{...draft,sources:[replacement],markdown:'换乘站已调整。'},
    }]})};
  };
  const tick = hours => store.pulse.tick({now:after(hours)});
  await tick(0);
  await tick(0.1);
  await tick(0.3);
  assert.equal(calls,1);
  await tick(0.4);
  assert.equal(calls,2);
  const receipt = await tick(0.5);
  assert(receipt.events.some(e=>e.kind==='prepared' && e.id===saved.id));
  await tick(0.8);
  await tick(0.9);
  assert.equal(calls,3);
  assert.equal(store.libraryStore.getPublic(saved.id).versionCount,2);
  assert.deepEqual(store.trackingItems.get(item.id),scheduled);
  assert(!store.state.messages.some(m=>m.advisorItem));
});

test('Only a changed referenced file wakes the open preparation and leaves the agreed check untouched', async t => {
  const wakes = [];
  const config = options(t);
  const store = new DotBridgeStore({...config,proactive:{...config.proactive,runLocalWake:async ({events})=>{
    wakes.push(...events);
    return {action:'silent'};
  }}});
  const {item} = store.trackingItems.upsert({...agenda,followUpAt:after(2).toISOString()}, {now});
  const attach = (text,fileName='星云方案.md') => {
    const attachment = ingestUploadedAttachmentBuffer({stateDir:store.stateDir, bytes:Buffer.from(text), fileName});
    const source = store.saveToLibrary({attachment}).item;
    return {id:source.id,attachmentId:attachment.id};
  };
  const original = attach('原稿');
  const saved = prepareForOwner(store,{item,preparation:{...plan,sources:[original]},now},()=>false);
  await store.pulse.tick({now});
  attach('无关资料','星云其他.md');
  await store.pulse.tick({now:after(0.25)});
  await store.pulse.tick({now:after(0.35)});
  assert.deepEqual(wakes,[]);
  const revision = attach('改期稿');
  await store.pulse.tick({now:after(0.5)});
  await store.pulse.tick({now:after(0.6)});
  assert.equal(wakes[0]?.kind,'preparation_change');
  assert.deepEqual(JSON.parse(wakes[0].text),{trackingId:item.id,documentId:saved.id,updates:[revision]});
  assert.deepEqual(store.trackingItems.get(item.id),item);
  await store.pulse.tick({now:after(0.8)});
  await store.pulse.tick({now:after(0.9)});
  assert.equal(wakes.length,1);
  store.removeSavedLibraryItem(saved.id);
  attach('第三稿');
  await store.pulse.tick({now:after(1.1)});
  await store.pulse.tick({now:after(1.2)});
  assert.equal(wakes.length,1);
});
