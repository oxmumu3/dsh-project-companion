import assert from 'node:assert/strict';
import test from 'node:test';
import {runLocalChiefWake} from '../src/mobile-bridge/lib/proactive-chief.mjs';

const decision = {id:'e0',revision:1,disposition:'decision',priority:'high',
  title:'录播间设备待更换',summary:'今晚录制前需要确认借用备用机。',text:'设备已送检。',
  quickReplies:['借用备用机','推迟录制']};
async function inspect(replyText, onPrompt = () => {}) {
  return runLocalChiefWake({
    store:{state:{rhythm:{}},sessionAdapter:{},trackingItems:{list:()=>[]}},
    runner:async ({prompt})=>{onPrompt(prompt);return {ok:true,replyText};},
    events:[{id:'source-row',key:'local-evt',source:'workspace',text:'录播间设备待更换。'}],
    dueFollowUps:[],rules:[],now:new Date('2026-12-30T01:04:00Z'),
  });
}
test('local no-tool fallback identifies the event and restates the item contract after evidence', async ()=>{
  let prompt;
  const result=await inspect(JSON.stringify({items:[decision]}),p=>prompt=p);
  assert.equal(result.items[0].advisorItem.disposition,'decision');
  assert.ok(prompt.indexOf('{"items":[{')>prompt.lastIndexOf('</event>'));
  assert.match(prompt,/sourceId/);
  assert.ok(prompt.slice(prompt.lastIndexOf('</event>')).includes('quickReplies'));
});
test('the local command array and JSON response produce identical decision cards',async ()=>{
  for(const body of [JSON.stringify([decision]),'\u0060\u0060\u0060json\n'+JSON.stringify([decision])+'\n\u0060\u0060\u0060',JSON.stringify(decision)]){
    const result=await inspect(body);
    assert.equal(result.items?.length,1);
    assert.equal(result.items[0].advisorItem.disposition,'decision');
    assert.equal(result.items[0].sourceEventKey,'local-evt');
    assert.deepEqual(result.items[0].quickReplies,decision.quickReplies);
  }
});
test('a malformed or unrelated array never grants a decision or consumes the event',async ()=>{
  for(const bad of ['[{"id":',JSON.stringify([{...decision,id:'e1'}]),JSON.stringify([{...decision,widgets:[{}]}]),JSON.stringify([{...decision,quickReplies:[]}])]){
    assert.equal((await inspect(bad)).action,'failed');
  }
  assert.equal((await inspect('[[PROACTIVE_SILENT]]')).action,'silent');
  const plain=await inspect('设备已送检，明天可取。');
  assert.equal(plain.action,'notify');
  assert.equal(plain.items,undefined);
});
