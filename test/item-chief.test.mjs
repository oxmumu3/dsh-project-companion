import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeItemOutreach } from '../src/mobile-bridge/lib/proactive-chief.mjs';
import { collectLinkedThreadContext } from '../src/mobile-bridge/lib/context-proactivity-policy.mjs';

const due = ['x','y','z'].map(id => ({ id, revision: 2, status: 'open' }));
const ctx = { scope: 'local', events: [], due, wakeId: 'test', store: { trackingItems: {
  validateNotifyItems([spec], { scope }) {
    const item = due.find(d => d.id === spec.id && d.revision === spec.expectedRevision);
    return item && scope === 'local' ? { ok: true, items: [{ item, spec }] } : { ok: false };
  },
} } };
const action = { id:'x', revision:2, disposition:'decision', priority:'high', title:'展示页打不开', summary:'访客无法使用，建议恢复入口。', text:'已核对本机服务。', quickReplies:['恢复入口','稍后'] };
test('advisor sends exactly one subject per independently settled message', () => {
  const result = normalizeItemOutreach([action, {...action,id:'y',disposition:'brief'}, {id:'z',revision:2,action:'silent'}], ctx);
  assert.equal(result.items.length, 3);
  assert.deepEqual(result.items.map(x=>x.quickReplies ?? []), [action.quickReplies,[],[]]);
  assert.deepEqual(result.items.map(x=>x.advisorItem.id), ['x','y','z']);
  assert.deepEqual(result.items.map(x=>x.action), ['notify','notify','silent']);
  assert.equal(result.items[1].strong,false);
  assert.deepEqual(result.items[0].notifyItems.map(i=>i.id),['x']);
});
test('reject stale, mixed, duplicated or unscoped decisions without dropping healthy siblings', () => {
  for (const bad of [[{...action, revision:1}],[{...action,notifyItems:['y']}],[action,action],[{...action,summary:''}],[{...action,quickReplies:[]}]]) {
    const r=normalizeItemOutreach([...bad,{...action,id:'y'}],ctx);
    assert.deepEqual(r.items.filter(i=>i.action==='notify').map(i=>i.advisorItem.id),['y']);
  }
  assert.equal(normalizeItemOutreach([action],{...ctx,scope:'google_isolated'}).action,'failed');
});
test('thread context accepts an explicit reply after another card and never borrows that card’s answer', () => {
  const messages=[{id:'f1',role:'assistant',proactive:true,advisorItem:{id:'x'}},{id:'f2',role:'assistant',proactive:true,advisorItem:{id:'y'}},
    {role:'user',text:'only x',replyToMessageId:'f1'},{role:'assistant',text:'reply x',replyToMessageId:'f1'},
    {role:'user',text:'only y',replyToMessageId:'f2'},{role:'user',text:'unrelated'},{role:'user',text:'other',replyToMessageId:'f1',privacyScope:'google_isolated'}];
  const threads=collectLinkedThreadContext(messages,[{id:'x',notifiedMessageIds:['f1']},{id:'y',notifiedMessageIds:['f2']}]);
  assert.deepEqual(threads.map(t=>t.subsequentConversation.map(m=>m.text)),[['only x','reply x'],['only y']]);
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
test('only the current decision can accept a reply, closure removes the action even without another broadcast', async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dot-item-e2e-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const s=new DotBridgeStore({stateDir:path.join(root,'bridge'),dshHome:path.join(root,'dsh'),
    dotMemoryHome:path.join(root,'memory'),codexHome:path.join(root,'codex'),dshRunner:async()=>({ok:true,replyText:'收到回复'})});
  const snap=()=>s.getSnapshot().messages.filter(x=>x.advisorItem);
  for (const id of ['first','second']) {
    const {item}=s.trackingItems.upsert({id,content:'同样的测试内容',kind:'watch'});
    const msg=normalizeItemOutreach([{...action,id,revision:item.revision}],{...ctx,store:s});
    await s.deliverProactiveOutreach({...msg.items[0],id:'pro-item-'+id,strongPush:false});
  }
  const [m,n]=snap();
  assert.notEqual(m.advisorItem.id,n.advisorItem.id);
  assert.notEqual(m.advisorItem.id,'first');
  assert.equal(m.advisorItem.revision,'1');
  s.trackingItems.markDone('first');
  assert.equal(snap()[0].advisorItem.disposition,'resolved');
  assert(!snap()[0].quickReplies?.length);
  assert.equal(snap()[1].advisorItem.disposition,'decision');
  const result=await s.handleCommand({text:'已核对',replyToMessageId:m.id}).catch(()=>({ok:false}));
  assert(!result.ok);
  assert(!s.state.messages.some(row=>row.replyToMessageId===m.id));
});
