// Exercise the actual Dot HTTP router, grant files and durable receipts. Nothing
// downstream of the adapter boundary needs access to an installed application.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createDotMobileServer} from '../src/mobile-bridge/lib/server.mjs';
import {atomicWriteJson} from '../src/mobile-bridge/lib/config.mjs';
import {activeGrant} from '../src/mobile-bridge/lib/live-session.mjs';

const base = '/api/cross-agent/sessions';
const key = () => randomBytes(32).toString('hex');
const endpoint = (id,verb) => base+'/'+encodeURIComponent(id)+'/'+verb;
const textBody = () => ({requestId:randomUUID(),text:'只改测试表第一列'});
const fail = liveCode => {throw Object.assign(Error(liveCode),{liveCode});};

async function setup(t,{separate=false}={}) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-session-http-')));
  const stateDir=path.join(root,'state'), dotMemoryHome=path.join(root,'memory');
  const cwd=path.join(root,'workspace'), dshHome=path.join(root,'dsh'), codexHome=path.join(root,'codex');
  for (const dir of [stateDir,cwd,codexHome,path.join(dshHome,'storages'),path.join(dotMemoryHome,'handoffs')])
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const sid=randomUUID(), created=randomUUID(), agId='ext:antigravity:'+sid, cxId='ext:codex:'+sid;
  const f={
    root, stateDir, dotMemoryHome, sid, cwd, agId, cxId, created, now:Date.now(),
    asks:[], reads:[], writes:[], creations:[], listed:[], ready:true, state:'idle',
    ag:{instanceId:randomUUID(),permissionPolicy:'manual',bearerToken:key()},
    scopeKey:key(), authorizes:true,
  };
  async function dispatch(binding,{commit,requestId,text}) {
    await f.beforeCommit?.();
    commit();
    f.writes.push({id:binding.id,requestId,text,cwd:binding.cwd});
    await f.afterCommit?.();
    return {status:'completed',reply:'原端已完成'};
  }
  async function history(binding) {
    f.reads.push(binding.id);
    await f.onRead?.();
    return [{role:'user',text:'这是我的问题'},{role:'tool',text:'private tool output'},
      {role:'assistant',text:'原端已完成',extra:'private metadata'}];
  }
  const liveOptions={
    now:()=>f.now,
    ...(separate?{}:{agConfig:path.join(root,'fake-ag','config.json')}),
    confirm:async input=>{ f.asks.push(input); await f.onAsk?.(); return f.authorizes; },
    inspect:async ({sessionId})=>({
      ready:f.ready, busy:f.busy, sessionId:f.returnedId || sessionId, scopeKey:f.scopeKey,
      policy:f.policy || 'workspace-write',cwd,
    }),
    resolveAg:async (_,sessionId)=>({
      ag:f.ag,cwd:f.childCwd && sessionId===created ? f.childCwd : cwd,
      state:f.state,sessionId:f.returnedId || sessionId,
    }),
    listAg:async file=>{f.listConfig=file;return {sessions:f.listed};},
    readAg:async (_,sessionId,binding)=>{if(binding.sessionId!==sessionId) fail('not_bound'); return history(binding);},
    readCodex:history,
    senders:{
      codex:input=>dispatch(input,input),
      antigravity:input=>dispatch(input.binding,input),
    },
    openAg:async input=>{
      input.commit();
      f.creations.push({source:input.binding.sessionId,cwd:input.cwd});
      return {sessionId:f.createId || created,cwd:input.cwd};
    },
  };
  let server, url;
  f.start=async()=>{
    server=createDotMobileServer({
      stateDir,dshHome,codexHome,dotMemoryHome,port:0,liveOptions,
      enableBonjour:false,enableTunnel:false,enableRendezvous:false,enableNotifications:false,
      fetchImpl:async()=>{throw Error('external network disabled');},
      dshRunner:async()=>{throw Error('native runner disabled');},
    });
    const started=await server.start({host:'127.0.0.1'});
    f.token=started.config.bearerToken;
    url='http://127.0.0.1:'+started.port;
  };
  f.restart=async()=>{await server.stop();await f.start();};
  f.rotate=()=>{
    const file=path.join(stateDir,'config.json');
    f.token=key();
    atomicWriteJson(file,{...JSON.parse(fs.readFileSync(file,'utf8')),bearerToken:f.token});
    const stamp=new Date(Date.now()+2000);
    fs.utimesSync(file,stamp,stamp);
  };
  // The forwarded header exercises the same remote allowlist as a mobile tunnel.
  f.request=async (route,body,{token=f.token,code=200,method=body===undefined?'GET':'POST'}={})=>{
    const response=await fetch(url+route,{
      method,headers:{'x-forwarded-for':'192.0.2.1','content-type':'application/json',
        ...(token ? {authorization:'Bearer '+token} : {})},
      body:body===undefined ? undefined : JSON.stringify(body),
      signal:AbortSignal.timeout(5000),
    });
    const result=await response.json();
    assert.equal(response.status,code,method+' '+route.split('?')[0]+' '+(result.code||result.status||''));
    return result;
  };
  f.link=(id,action='authorize',options)=>f.request(endpoint(id,'link'),{action},options);
  f.send=(id,body=textBody(),options)=>f.request(endpoint(id,'continue'),body,options);
  f.history=(id,options)=>f.request(endpoint(id,'history'),undefined,options);
  f.create=(body,options)=>f.request(endpoint(agId,'new'),body,options);
  f.grant=id=>activeGrant(stateDir,f.token,id);
  t.after(async()=>{try{await server?.stop();}finally{fs.rmSync(root,{recursive:true,force:true});}});
  await f.start();
  return f;
}

test('isolated home never resolves the default AG config, explicit test profile stays scoped',async t=>{
  const separate=await setup(t,{separate:true});
  await separate.request(base);
  assert.equal(separate.listConfig,null);
  const scoped=await setup(t);
  await scoped.request(base);
  assert.equal(scoped.listConfig,path.join(scoped.root,'fake-ag','config.json'));
});

test('forwarded live routes reject query tokens, wrong methods, malformed IDs and unsupported agents',async t=>{
  const f=await setup(t);
  for (const [verb,body] of [['new',{requestId:randomUUID()}],['continue',textBody()],['link',{action:'authorize'}],['history',undefined]]) {
    const route=endpoint(f.agId,verb);
    for(const token of [null,key()]) await f.request(route,body,{token,code:401});
    for(const token of [null,f.token]) await f.request(route+'?token='+f.token,body,{token,code:401});
    await f.request(route,body===undefined ? {} : undefined,{code:404});
  }
  for(const id of ['ext:codex:na','ext:antigravity:'+f.sid+':more','ext:claude-code:'+f.sid,'ext:codex:'])
    await f.link(id,'authorize',{code:400});
  assert.deepEqual([f.asks,f.writes,f.reads,f.creations],[[],[],[],[]]);
});

test('recent summaries are read-only until Mac approval, and denied prompts do not authorize a sender',async t=>{
  const f=await setup(t);
  f.listed=[{sessionId:f.sid,cwd:f.cwd,title:'正在准备测试文件',summary:'测试摘要',state:'busy'}];
  const list=await f.request(base);
  assert.equal(list.sessions.find(s=>s.id===f.agId)?.status,'running');
  assert.ok(!JSON.stringify(list).includes(f.cwd));
  assert.equal((await f.request(base+'?token='+f.token,undefined,{token:null})).sessions.length,0);
  assert.equal((await f.link(f.agId,'check')).status,'available');
  assert.equal((await f.history(f.agId)).status,'not_bound');
  assert.equal((await f.send(f.agId)).status,'not_bound');
  f.authorizes=false;
  assert.equal((await f.link(f.agId)).status,'denied');
  assert.equal((await f.send(f.agId)).status,'not_bound');
  assert.equal(f.grant(f.agId),null);
  assert.deepEqual([f.reads,f.writes],[[],[]]);
});

test('off-page Codex owner is checked directly and a grant never transfers to another agent or ID',async t=>{
  const f=await setup(t);
  const day=new Date().toISOString().slice(0,10);
  const rows=Array.from({length:65},(_,i)=>({
    ts:new Date(f.now-i*1000).toISOString(),agent:'codex',sessionId:i===64 ? f.sid : randomUUID(),
    workspace:'workspace',title:'同名测试项目',summary:'同一份摘要',status:'done',
  }));
  fs.writeFileSync(path.join(f.dotMemoryHome,'handoffs',day+'.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const list=await f.request(base);
  assert.equal(list.sessions.length,60);
  assert.ok(!list.sessions.some(row=>row.id===f.cxId));
  assert.equal((await f.link(f.cxId)).status,'ready');
  assert.equal((await f.link(f.cxId,'check')).status,'ready');
  assert.deepEqual((await f.history(f.cxId)).messages,[
    {role:'user',text:'这是我的问题'},{role:'assistant',text:'原端已完成'},
  ]);
  for(const wrong of [f.agId,list.sessions[0].id]) {
    assert.equal((await f.send(wrong)).status,'not_bound');
    assert.equal((await f.history(wrong)).status,'not_bound');
  }
  const message={...textBody(),sessionId:randomUUID(),cwd:f.root,agent:'antigravity'};
  assert.equal((await f.send(f.cxId,message)).status,'completed');
  assert.deepEqual(f.writes,[{id:f.cxId,cwd:f.cwd,requestId:message.requestId,text:message.text}]);
  assert.equal(f.asks.length,1);
});

test('busy, pending approval, unsupported and mismatched owners do not cause an authorization prompt',async t=>{
  const f=await setup(t);
  f.ready=false;
  assert.equal((await f.link(f.cxId)).status,'owner_unavailable');
  f.busy=true;
  assert.equal((await f.link(f.cxId)).status,'busy');
  f.ready=true; f.busy=false;
  f.policy='unrestricted';
  assert.equal((await f.link(f.cxId)).status,'owner_unavailable');
  f.state='busy';
  assert.equal((await f.link(f.agId)).status,'ag_busy');
  f.state='approval';
  assert.equal((await f.link(f.agId)).status,'ag_approval');
  f.state='idle'; f.policy='workspace-write'; f.returnedId=randomUUID();
  assert.equal((await f.link(f.agId)).status,'ag_unattached');
  assert.equal((await f.link(f.cxId)).status,'owner_unavailable');
  assert.deepEqual([f.asks,f.writes],[[],[]]);
});

test('AG account, policy and Codex scope changes while the approval is open invalidate that approval',async t=>{
  const f=await setup(t);
  for(const [id,change] of [
    [f.agId,()=>{f.ag.permissionPolicy='auto_all';}],
    [f.agId,()=>{f.ag.instanceId=randomUUID();}],
    [f.agId,()=>{f.ag.bearerToken=key();}],
    [f.cxId,()=>{f.scopeKey=key();}],
  ]) {
    f.now+=15000;
    f.onAsk=change;
    assert.equal((await f.link(id)).status,'not_bound');
    assert.equal(f.grant(id),null);
    assert.equal((await f.send(id)).status,'not_bound');
  }
  assert.equal(f.writes.length,0);
});

test('changing Dot pairing during a history read discards the old response and invalidates its grant',async t=>{
  const f=await setup(t);
  assert.equal((await f.link(f.cxId)).status,'ready');
  const previous=f.token;
  f.onRead=f.rotate;
  const out=await f.history(f.cxId,{code:401});
  assert.equal(out.messages,undefined);
  await f.history(f.cxId,{token:previous,code:401});
  assert.equal((await f.history(f.cxId)).status,'not_bound');
  assert.equal((await f.send(f.cxId)).status,'not_bound');
  assert.equal(f.writes.length,0);
});

test('Mac grant revocation during a read or before commit suppresses history and prevents sending',async t=>{
  const f=await setup(t);
  assert.equal((await f.link(f.agId)).status,'ready');
  f.onRead=()=>f.link(f.agId,'revoke');
  const out=await f.history(f.agId);
  assert.equal(out.status,'not_bound');
  assert.equal(out.messages,undefined);
  f.now+=15000;
  assert.equal((await f.link(f.agId)).status,'ready');
  f.beforeCommit=()=>f.link(f.agId,'revoke');
  assert.equal((await f.send(f.agId)).status,'not_bound');
  assert.equal(f.writes.length,0);
});

test('after dispatch revoked access never reports an unsent action or exposes the reply',async t=>{
  const f=await setup(t);
  for (const id of [f.agId,f.cxId]) {
    assert.equal((await f.link(id)).status,'ready');
    const body=textBody();
    f.afterCommit=()=>f.link(id,'revoke');
    assert.deepEqual(await f.send(id,body,{code:202}),{ok:false,status:'unconfirmed'});
    assert.equal((await f.history(id)).status,'not_bound');
    assert.equal((await f.link(id)).status,'ready');
    assert.deepEqual(await f.send(id,body),{ok:true,status:'completed',duplicate:true});
    assert.equal(f.writes.filter(x=>x.id===id).length,1);
  }
});

test('one dispatch survives reconnect, altered retries and restarts without persisting a conversation',async t=>{
  const f=await setup(t);
  assert.equal((await f.link(f.agId)).status,'ready');
  const body=textBody();
  assert.deepEqual(await f.send(f.agId,body),{ok:true,status:'completed',reply:'原端已完成'});
  await f.restart();
  assert.deepEqual(await f.send(f.agId,body),{ok:true,status:'completed',duplicate:true});
  assert.equal((await f.send(f.agId,{...body,text:'不同内容'})).status,'request_id_reused');
  assert.equal(f.writes.length,1);
  for (const dir of ['live-bindings','live-receipts']) {
    const folder=path.join(f.stateDir,dir);
    for(const name of fs.readdirSync(folder)) {
      const file=path.join(folder,name);
      assert.equal(fs.statSync(file).mode & 0o077,0);
      const content=fs.readFileSync(file,'utf8');
      for(const secret of [f.token,f.ag.bearerToken,body.text,'原端已完成']) assert.ok(!content.includes(secret));
    }
  }
});

test('in-flight duplicate receives an uncertain receipt, different request is busy, and no retry is issued on disconnect',async t=>{
  const f=await setup(t);
  assert.equal((await f.link(f.cxId)).status,'ready');
  const body=textBody();
  let started,release;
  const ready=new Promise(resolve=>{started=resolve;});
  const held=new Promise(resolve=>{release=resolve;});
  f.afterCommit=async()=>{started();await held;throw Error('simulated lost response');};
  const pending=f.send(f.cxId,body,{code:202});
  try {
    await Promise.race([ready,pending.then(()=>{throw Error('missing commit');})]);
    assert.deepEqual(await f.send(f.cxId,body,{code:202}),{ok:false,status:'unconfirmed',duplicate:true});
    assert.equal((await f.send(f.cxId)).status,'busy');
  } finally {release();}
  assert.equal((await pending).status,'unconfirmed');
  await f.restart();
  assert.equal((await f.send(f.cxId,body,{code:202})).duplicate,true);
  assert.equal(f.writes.length,1);
});

test('new AG session requires its own approval, retains the workspace and returns the same new ID on replay',async t=>{
  const f=await setup(t);
  const body={requestId:randomUUID(),cwd:f.root,sessionId:randomUUID()};
  assert.equal((await f.create(body)).status,'not_bound');
  assert.equal((await f.link(f.agId)).status,'ready');
  f.now+=15000;
  assert.equal((await f.request(endpoint(f.cxId,'new'),body)).status,'invalid_request');
  const out=await f.create(body);
  assert.deepEqual(out,{ok:true,status:'ready',sessionId:f.created});
  assert.deepEqual(f.asks.map(x=>x.createNew),[false,true]);
  assert.deepEqual(f.creations,[{source:f.sid,cwd:f.cwd}]);
  const target='ext:antigravity:'+f.created;
  assert.equal((await f.link(target,'check')).status,'ready');
  assert.equal((await f.send(target)).status,'completed');
  assert.equal(f.writes[0].id,target);
  await f.restart();
  assert.deepEqual(await f.create(body),{...out,duplicate:true});
  assert.equal(f.creations.length,1);
  assert.equal(f.asks.length,2);
});

test('new AG session that resolves to a different workspace never gets a grant or an automatic retry',async t=>{
  const f=await setup(t);
  assert.equal((await f.link(f.agId)).status,'ready');
  f.now+=15000;
  f.childCwd=f.root;
  const body={requestId:randomUUID()};
  assert.equal((await f.create(body,{code:202})).status,'unconfirmed');
  assert.equal(f.grant('ext:antigravity:'+f.created),null);
  assert.equal((await f.create(body,{code:202})).duplicate,true);
  assert.equal(f.creations.length,1);
});

test('token rotation between requests is effective immediately, without a health probe or reconnect',async t=>{
  const f=await setup(t);
  assert.equal((await f.link(f.agId)).status,'ready');
  f.rotate();
  assert.equal((await f.history(f.agId)).status,'not_bound');
  assert.equal((await f.link(f.agId,'check')).status,'available');
  assert.deepEqual(f.reads,[]);
});

test('old token presented first after pairing rotation cannot retrieve the cross-agent list',async t=>{
  const f=await setup(t);
  const old=f.token;
  f.rotate();
  const result=await f.request(base,undefined,{token:old,code:401});
  assert.equal(result.sessions,undefined);
  assert.ok((await f.request(base)).ok);
});
