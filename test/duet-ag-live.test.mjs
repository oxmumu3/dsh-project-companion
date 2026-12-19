import assert from 'node:assert/strict';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {WebSocketServer} from 'ws';
import {
  verifyAgEndpoint, agIndex, agOwner, agHistory, newAg, sendAg,
} from '../src/mobile-bridge/lib/ag-live.mjs';

const rejected = liveCode => e => e?.liveCode === liveCode;
const request = (f, extra={}) => ({
  binding:f.binding, requestId:f.requestId, text:'第二轮',
  commit:() => f.commits++, ...extra,
});
const create = (f,extra={}) => ({
  agConfig:f.agConfig, cwd:f.cwd, binding:f.binding, commit:() => f.commits++, ...extra,
});

async function fixture(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-mobile-ag-')));
  const agConfig = path.join(cwd,'config.json');
  const sessionId = randomUUID();
  const token = randomUUID();
  const instanceId = randomUUID();
  const f = {
    agConfig, cwd, sessionId, requestId:randomUUID(), commits:0, calls:[], auth:0, prompts:[],
    engine:'desktop_rpc', active:'desktop_rpc', proof:true, newId:randomUUID(),
    row:{id:sessionId,surface:'desktop',origin:'desktop',workspacePath:cwd,status:'done',
      title:'项目 A',summary:'正在准备第二轮',updatedAtMs:12345,
      messages:[{role:'user',text:'第一轮'},{role:'tool_group',text:'private'},
        {role:'assistant',text:'第一轮完成',attachments:['private']}]},
    binding:{agConfig,cwd,sessionId,instanceId,agPolicy:'auto_all',
      agFingerprint:createHash('sha256').update(token).digest('hex')},
  };
  const server = http.createServer((req,res) => {
    const send = (body,status=200) => { res.writeHead(status,{'Content-Type':'application/json'}); res.end(JSON.stringify(body)); };
    const host = {instanceId,activeEngine:f.active,engineMode:'desktop_rpc',desktopRpcConnected:true};
    const url = new URL(req.url,'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      assert.equal(req.headers.authorization,undefined);
      const nonce = url.searchParams.get('challenge');
      const proof = createHmac('sha256',token).update('ag-health-v1:'+nonce+':'+instanceId).digest('hex');
      return send({ok:true,service:'ag-mobile-bridge',...host,authProof:f.proof ? proof : 'bad'});
    }
    f.auth++;
    assert.equal(req.headers.authorization,'Bearer '+token);
    if (url.pathname === '/api/overview') return send({
      host, sessions:[f.row,...(f.extras||[])],workspaces:[{exists:true,path:cwd}],
    });
    if (url.pathname === '/api/sessions/'+sessionId) return send(f.row);
    if (url.pathname === '/api/sessions/'+f.newId) return send({...f.row,id:f.newId});
    send({},404);
  });
  const wss = new WebSocketServer({server});
  wss.on('connection',(ws,req) => {
    assert.equal(req.headers.authorization,'Bearer '+token);
    assert.equal(req.url,'/acp/ws?surface=desktop');
    ws.on('message',buf => {
      const {id,method,params} = JSON.parse(buf.toString());
      f.calls.push(method);
      const reply = result => ws.send(JSON.stringify({jsonrpc:'2.0',id,result}));
      const notify = (method,values={},extra={}) => ws.send(JSON.stringify({
        jsonrpc:'2.0',method,params:{sessionId,...values},...extra,
      }));
      if (method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{_meta:{antigravity:{engine:f.engine}}}});
      if (method === 'session/new') return reply({sessionId:f.newId,cwd});
      if (method === 'session/load') {
        assert.equal(params.sessionId,sessionId);
        assert.equal(params.cwd,cwd);
        f.onLoad?.();
        return reply({sessionId:f.switched || sessionId});
      }
      assert.equal(method,'session/prompt');
      assert.equal(params.sessionId,sessionId);
      f.prompts.push(params);
      const chunk = (text,session=sessionId,kind='agent_message_chunk') => notify('session/update',{
        sessionId:session,update:{sessionUpdate:kind,content:{type:'text',text}},
      });
      chunk('before-accept');
      notify('ag/prompt_accepted',{clientMessageId:f.rejectAck ? randomUUID() : params._meta.clientMessageId,
        engine:'desktop_rpc', deduplicated:Boolean(f.dupe)});
      if (f.disconnect) return ws.close();
      if (f.permission) { notify(f.permission,{}, {id:'approval-1'}); return; }
      chunk('other',randomUUID());
      chunk('private',sessionId,'agent_thought_chunk');
      chunk('答'); chunk('案');
      reply({stopReason:'end_turn'});
    });
  });
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close(); server.close(); server.closeAllConnections();
    fs.rmSync(cwd,{recursive:true,force:true});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  f.config = {instanceId,port:server.address().port,bearerToken:token,permissionPolicy:f.binding.agPolicy};
  fs.writeFileSync(agConfig,JSON.stringify(f.config),{mode:0o600});
  return f;
}

test('AG desktop sessions are filtered, newest rows retain their actual time, and history omits tool details',async t => {
  const f = await fixture(t);
  f.extras = [{surface:'cli'}, {surface:'ide'}, {origin:'mobile_handoff'}, {overwrittenByDesktop:true},
    {pendingDesktopReload:true}, {privacyScope:'google_isolated'}, {status:'handed_off'}, {workspacePath:''},
    {status:'running'}, {pendingQuestion:{title:'confirm'}}].map(x=>({...f.row,id:randomUUID(),...x}));
  const view = await agIndex(f.agConfig);
  assert.equal(view.sessions.length,3);
  assert.deepEqual(view.occupied.map(o=>o.state),['busy','approval']);
  assert.equal(view.sessions[0].ts,new Date(12345).toISOString());
  assert.ok(!JSON.stringify(view).includes(f.config.bearerToken));
  assert.equal((await agOwner(f.agConfig,f.sessionId)).sessionId,f.sessionId);
  assert.deepEqual(await agHistory(f.agConfig,f.sessionId,f.binding),
    [{role:'user',text:'第一轮'},{role:'assistant',text:'第一轮完成'}]);
  await assert.rejects(agHistory(f.agConfig,randomUUID(),f.binding),rejected('not_bound'));
  await assert.rejects(agHistory(f.agConfig,f.sessionId),rejected('not_bound'));
  await assert.rejects(agHistory(f.agConfig,f.sessionId,{...f.binding,cwd:path.dirname(f.cwd)}),rejected('not_bound'));
  await assert.rejects(agOwner(f.agConfig,'../admin'),rejected('ag_unattached'));
});

test('AG checks private config, endpoint proof and approval policy before disclosing a bearer',async t => {
  const f = await fixture(t);
  fs.chmodSync(f.agConfig,0o644);
  await assert.rejects(verifyAgEndpoint(f.agConfig),rejected('not_bound'));
  fs.chmodSync(f.agConfig,0o600);
  const alias = path.join(f.cwd,'alias.json');
  fs.symlinkSync(f.agConfig,alias);
  await assert.rejects(verifyAgEndpoint(alias),rejected('not_bound'));
  for (const patch of [{agPolicy:'manual'},{instanceId:randomUUID()},{agFingerprint:'bad'}]) {
    await assert.rejects(sendAg(request(f,{binding:{...f.binding,...patch}})),rejected('not_bound'));
  }
  f.proof = false;
  await assert.rejects(sendAg(request(f)),rejected('not_bound'));
  assert.equal(f.auth,0);
  assert.equal(f.commits,0);
});

test('AG rejects desktop-to-ACP fallback before load, even if health was green',async t => {
  const f = await fixture(t);
  f.active = 'acp';
  await assert.rejects(sendAg(request(f)),rejected('ag_offline'));
  assert.deepEqual(f.calls,[]);
  f.active = 'desktop_rpc';
  f.engine = 'acp';
  await assert.rejects(sendAg(request(f)),rejected('ag_update_required'));
  await assert.rejects(newAg(create(f)),rejected('ag_update_required'));
  assert.deepEqual(f.calls,['initialize','initialize']);
  assert.equal(f.commits,0);
});

test('AG revalidates activity, owner, policy and target after loading the original conversation',async t => {
  const f = await fixture(t);
  f.row.inFlight = true;
  await assert.rejects(sendAg(request(f)),rejected('ag_busy'));
  f.row.inFlight = false;
  f.row.acceptedClientMessageIds = [f.requestId];
  await assert.rejects(sendAg(request(f)),rejected('duplicate'));
  f.row.acceptedClientMessageIds = [];
  f.switched = randomUUID();
  await assert.rejects(sendAg(request(f)),rejected('ag_unattached'));
  f.switched = '';
  f.onLoad = () => { f.row.pendingPermissionSummary = {}; };
  await assert.rejects(sendAg(request(f)),rejected('ag_approval'));
  f.row.pendingPermissionSummary = null;
  f.onLoad = () => { f.row.workspacePath = path.dirname(f.cwd); };
  await assert.rejects(sendAg(request(f)),rejected('not_bound'));
  f.row.workspacePath = f.cwd;
  f.onLoad = () => fs.writeFileSync(f.agConfig,JSON.stringify({...f.config,permissionPolicy:'manual'}));
  await assert.rejects(sendAg(request(f)),rejected('not_bound'));
  assert.equal(f.commits,0);
  assert.equal(f.prompts.length,0);
});

test('AG issues a single prompt and only accepts the matching receipt, session and public answer',async t => {
  const f = await fixture(t);
  assert.deepEqual(await sendAg(request(f)),{status:'completed',reply:'答案'});
  assert.equal(f.commits,1);
  assert.deepEqual(f.calls,['initialize','session/load','session/prompt']);
  assert.deepEqual(f.prompts,[{sessionId:f.sessionId,prompt:[{type:'text',text:'第二轮'}],_meta:{clientMessageId:f.requestId}}]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.agConfig)),f.config);
});

test('AG never retries unconfirmed prompts or answers an approval or question on the owner’s behalf',async t => {
  const f = await fixture(t);
  for (const [key,value,status] of [
    ['rejectAck',true,'unconfirmed'],['disconnect',true,'unconfirmed'],['dupe',true,'duplicate'],
    ['permission','session/request_permission','approval_on_owner'],['permission','elicitation/create','approval_on_owner'],
  ]) {
    f[key] = value;
    assert.deepEqual(await sendAg(request(f,{requestId:randomUUID()})),{status});
    delete f[key];
  }
  assert.equal(f.prompts.length,5);
  assert.equal(f.commits,5);
});

test('AG new session stays in the bound workspace, and revoked commits never dispatch',async t => {
  const f = await fixture(t);
  const revoke = () => { throw Object.assign(Error('revoked'),{liveCode:'not_bound'}); };
  await assert.rejects(sendAg(request(f,{commit:revoke})),rejected('not_bound'));
  await assert.rejects(newAg(create(f,{commit:revoke})),rejected('not_bound'));
  await assert.rejects(newAg(create(f,{cwd:path.dirname(f.cwd)})),rejected('not_bound'));
  assert.equal(f.prompts.length,0);
  assert.ok(!f.calls.includes('session/new'));
  assert.deepEqual(await newAg(create(f)),{sessionId:f.newId,cwd:f.cwd});
  assert.equal(f.commits,1);
  assert.equal(f.calls.filter(m=>m==='session/new').length,1);
});
