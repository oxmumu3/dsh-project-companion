import test from 'node:test';
import assert from 'node:assert/strict';
import {desktopRoute} from '../client/desktop-route.js';
import {createTodayController} from '../src/today-route.js';

test('a bound channel cannot take over the capsule or the floating command', async () => {
  const cache = {};
  const sent = [];
  const target = {sessionId:'desk',revision:'native:desk'};
  const api = createTodayController({
    ledger:{internal(){},setState(){}}, foregroundSession:async ()=>'bound',
    desktopSession:()=>target.sessionId, promptSession:async id=>sent.push(id)
  });
  const main = desktopRoute({controller:{restore:async()=>target, resolve:async t=>t},cache,
    post:(path,body)=>{assert.equal(path,'/api/project_companion/say');return api.say(body);}});
  const shown = await main.target();
  assert.equal(shown.sessionId,'desk');
  assert.equal((await main.send('继续', shown)).ok,true);
  assert.deepEqual(sent,[shown.sessionId]);
  cache.localConversation = {sessionId:'new'};
  assert.equal((await main.send('旧草稿', shown)).ok,false);
  assert.deepEqual(sent,['desk']);
});

test('cold activation creates one desktop conversation and never claims success for a mismatched receipt', async () => {
  const created = [], saved = [];
  const main = desktopRoute({cache:{}, controller:{restore:async()=>null, remember:async id=>saved.push(id)},
    sessions:{create:async()=>{created.push('desk');return 'desk';}}, post:async()=>({ok:true,sessionId:'other'})});
  const [a,b] = await Promise.all([main.target(),main.target()]);
  assert.deepEqual(created,['desk']);
  assert.deepEqual(saved,['desk']);
  assert.equal(a,b);
  assert.equal((await main.send('继续',a)).ok,false);
});

test('fresh Dot main is a standard session in the host default workspace', async () => {
  const calls=[];
  const main = desktopRoute({cache:{},controller:{restore:async()=>null, remember:async()=>true},
    workspaces:{initializeDefault:async()=>({workspaceId:'ws'})},
    sessions:{create:async options=>{calls.push(options);return 'desk';}}});
  await main.target();
  assert.deepEqual(calls,[{workspaceId:'ws', agentPreset:'standard'}]);
});

test('the recent log shows real text, never tools, synthetic prompts or previous calls', async () => {
  const {visibleTurns}=await import('../client/desktop-transcript.js');
  const text = value=>[{type:'text',text:value}];
  const row=(seq,type,data)=>({type:'event',event:{type,seq,data}});
  const entries=[row(1,'user/message',{source:{kind:'user'},content:text('甲')}),
    row(2,'user/message',{source:{kind:'system'},content:text('hidden')}),
    row(3,'assistant/message',{message:{content:[{type:'thinking',text:'hidden'},...text('乙')]}})];
  assert.deepEqual(visibleTurns(entries).map(t=>t.text),['甲','乙']);
  assert.deepEqual(visibleTurns([]),[]);
});
