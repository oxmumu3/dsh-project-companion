import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { inspectCodexQueue, sendCodexQueue, codexHistory, codexTranscript } from '../src/mobile-bridge/lib/codex-queue.mjs';

test('only a completed human turn and final answer are visible, newest last', async()=>{
  const user=(...values)=>({type:'userMessage',content:values.map(text=>({type:'text',text}))});
  const answer=(text,phase='final_answer')=>({type:'agentMessage',phase,text});
  const turn=(...items)=>({status:'completed',items});
  const history=[
    {...turn(user('later'),answer('draft')),status:'inProgress'},
    turn(user('again'),answer('never show','partial_answer'),answer('done\n<oai-mem-citation>internal</oai-mem-citation>')),
    turn({type:'functionCallOutput',text:'tool result'},answer('generated turn')),
    turn(user('<environment_context>private'),answer('unrequested')),
    turn(user('pending'),answer('in progress','commentary')),
    turn(user('# AGENTS.md instructions for private project','hello'),
      {type:'reasoning',text:'thought'}, {type:'hookPrompt',text:'internal'},
      {type:'userMessage',content:[{type:'image',text:'image data'}]},
      answer('comment','commentary'),answer('world')),
  ];
  assert.deepEqual(codexTranscript(history),[
    {role:'user',text:'hello'},{role:'assistant',text:'world'},
    {role:'user',text:'again'},{role:'assistant',text:'done'},
  ]);
  assert.equal(codexTranscript(new Array(25).fill(history[1])).length,20);
  await assert.rejects(codexHistory(),{liveCode:'not_bound'});
  await assert.rejects(codexHistory({id:'ext:codex:other',sessionId:randomUUID(),mode:'queue',agent:'codex',scopeKey:'a'}),{liveCode:'not_bound'});
});

test('queue requires a specific local home and UUID, never a name or path', async () => {
  for (const params of [
    {}, { codexHome: '.', sessionId:randomUUID() }, { codexHome:os.tmpdir(), sessionId:'../../elsewhere' },
    { codexHome:os.tmpdir(), sessionId:'named thread' }, { codexHome:null, sessionId:randomUUID() },
  ]) {
    assert.equal(await inspectCodexQueue(params), null);
    let commits = 0;
    const result = await sendCodexQueue({ ...params, text:'fixture', cwd:os.tmpdir(), requestId:randomUUID(), commit(){ commits++; } });
    assert.equal(result.status,'owner_unavailable');
    assert.equal(commits,0);
  }
});

test('invalid input, missing reauthorization, and unverifiable code never reserve a send',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dot-input-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let writes=0;
  const base={codexHome:root,cwd:root,sessionId:randomUUID(),requestId:randomUUID(),text:'sample',commit(){ writes++; }};
  for (const bad of [{text:' '},{text:'x'.repeat(8193)},{requestId:''},{requestId:'a/b'},{commit:null},{cwd:'relative'}]) {
    assert.equal((await sendCodexQueue({...base,...bad})).status,'owner_unavailable');
  }
  fs.chmodSync(root,0o777);
  assert.equal(await inspectCodexQueue(base),null);
  assert.equal((await sendCodexQueue(base)).status,'owner_unavailable');
  assert.equal(writes,0);
});

// Enable explicitly on a Mac with the signed app. Never touches the normal profile.
test('the original stdio owner consumes one queue item and can continue on the same ID', {
  skip: process.env.DOT_TEST_CODEX_QUEUE !== '1', timeout:145000,
}, async t => {
  const cli='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-codex-rpc-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  let calls=0;
  const server=createServer(async(req,res)=>{
    for await (const data of req) void data;
    const n=String(++calls), text='fixture-reply-'+n;
    const item={type:'message',id:'msg_'+n,role:'assistant',content:[{type:'output_text',text}]};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    for (const event of [
      {type:'response.created',response:{id:'resp_'+n}},
      {type:'response.output_item.added',item:{...item,content:[]},output_index:0},
      {type:'response.output_text.delta',delta:text,output_index:0,content_index:0,item_id:item.id},
      {type:'response.output_item.done',item,output_index:0},
      {type:'response.completed',response:{id:'resp_'+n,output:[item],status:'completed'}},
    ]) res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  fs.writeFileSync(path.join(home,'config.toml'),[
    'model = "gpt-5.4"', 'model_provider = "fixture"', 'approval_policy = "on-request"',
    'sandbox_mode = "read-only"', '[analytics]', 'enabled = false', '[features]',
    'daemon_auto_start = false','daemon_updates = false','[model_providers.fixture]',
    'name = "Fixture"','wire_api = "responses"',
    'base_url = "http://127.0.0.1:'+server.address().port+'/v1"',
    'request_max_retries = 0','stream_max_retries = 0',
  ].join('\n'));
  const child=spawn(cli,['app-server','--stdio'],{
    cwd:home,stdio:['pipe','pipe','ignore'],env:{HOME:home,CODEX_HOME:home,TMPDIR:home,
      PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',
      HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'},
  });
  t.after(()=>{if (child.exitCode===null) child.kill('SIGTERM');});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let n=0;
  async function read(where){
    for(;;){
      const next=await lines.next();
      assert.ok(!next.done,'fixture process exited');
      const msg=JSON.parse(next.value);
      if(where(msg))return msg;
    }
  }
  async function call(method,params){
    const id=++n;
    child.stdin.write(JSON.stringify({id,method,params})+'\n');
    const msg=await read(x=>x.id===id);
    assert.equal(msg.error,undefined);
    return msg.result;
  }
  await call('initialize',{clientInfo:{name:'dot_fixture',version:'1'}});
  child.stdin.write('{"method":"initialized"}\n');
  const threadId=(await call('thread/start',{cwd:home,ephemeral:false})).thread.id;
  async function turn(text){
    await call('turn/start',{threadId,input:[{type:'text',text}]});
    const result=await read(x=>x.method==='turn/completed' && x.params.threadId===threadId);
    assert.equal(result.params.turn.status,'completed');
  }
  await turn('A-first');
  const identity={codexHome:home,sessionId:threadId};
  const inspected=await inspectCodexQueue(identity);
  assert.equal(inspected?.cwd,home);
  assert.equal(inspected?.policy,'read-only');
  let commits=0;
  const requestId=randomUUID();
  const send={...identity,cwd:home,requestId,text:'B-mobile',commit(){commits++;}};
  assert.equal((await sendCodexQueue({...send,cwd:'/'})).status,'owner_unavailable');
  assert.equal(commits,0);
  assert.deepEqual(await sendCodexQueue(send),{status:'completed',reply:'fixture-reply-2'});
  assert.equal(commits,1);
  await read(x=>x.method==='turn/completed' && x.params.threadId===threadId);
  await turn('C-last');
  const {thread}=await call('thread/read',{threadId,includeTurns:true});
  assert.equal(thread.id,threadId);
  assert.equal(thread.turns.length,3);
  assert.equal(thread.turns[1].items.find(i=>i.type==='userMessage').clientId,requestId);
  const binding={...identity, ...inspected, mode:'queue', agent:'codex', id:'ext:codex:'+threadId};
  await assert.rejects(codexHistory({...binding,scopeKey:'0'.repeat(64)}),{liveCode:'not_bound'});
  assert.equal(calls,3);
});
