// AG Mobile is the only writer. Never open a second CLI, hand off or change settings.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { sanitizeCrossAgentText } from './cross-agent-activity.mjs';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const error = liveCode => Object.assign(new Error(liveCode), { liveCode });
const fail = code => { throw error(code); };
const validId = id => typeof id === 'string' && uuid.test(id);
const clean = (s,n) => typeof s === 'string' ? sanitizeCrossAgentText(s,'',n) : '';

function readConfig(file) {
  let fd;
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !process.getuid) fail('not_bound');
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 65536) fail('not_bound');
    const {instanceId,port,bearerToken,permissionPolicy} = JSON.parse(fs.readFileSync(fd,'utf8'));
    if (!instanceId || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof bearerToken !== 'string' || !/^[!-~]{32,256}$/.test(bearerToken) ||
        !['manual','read_only_auto','auto_all'].includes(permissionPolicy)) fail('not_bound');
    // Avoid accidentally returning pairing material in logs or JSON views.
    return Object.defineProperty({instanceId,port,permissionPolicy}, 'bearerToken', { value:bearerToken });
  } catch (e) {
    fail(e.code === 'ENOENT' ? 'ag_offline' : 'not_bound');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function get(ag, route, authenticated = true) {
  return new Promise((resolve,reject) => {
    const failed = () => reject(error('ag_offline'));
    const req = http.get({
      hostname:'127.0.0.1', port:ag.port, path:route, agent:false, signal:AbortSignal.timeout(6000),
      headers:authenticated ? { Authorization:'Bearer '+ag.bearerToken } : {},
    }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('error',failed);
      if (res.statusCode !== 200) {
        reject(error(res.statusCode === 404 ? 'ag_unattached' : 'ag_offline'));
        res.destroy();
        return;
      }
      res.on('data',chunk => {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) { failed(); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end',() => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { failed(); }
      });
    });
    req.on('error',failed);
  });
}

function checkEngine(host) {
  if (!host?.activeEngine) fail('ag_update_required');
  if (host.engineMode !== 'desktop_rpc' || host.activeEngine !== 'desktop_rpc' ||
      host.desktopRpcConnected !== true) fail('ag_offline');
}

export async function verifyAgEndpoint(agConfig, binding) {
  const ag = readConfig(agConfig);
  if (binding && (ag.instanceId !== binding.instanceId || sha(ag.bearerToken) !== binding.agFingerprint ||
      ag.permissionPolicy !== binding.agPolicy)) fail('not_bound');
  const nonce = crypto.randomBytes(24).toString('hex');
  const proof = await get(ag, '/api/health?challenge='+nonce, false);
  const expected = crypto.createHmac('sha256',ag.bearerToken)
    .update('ag-health-v1:'+nonce+':'+ag.instanceId).digest('hex');
  if (!proof?.ok || proof.service !== 'ag-mobile-bridge' || proof.instanceId !== ag.instanceId ||
      proof.authProof !== expected) fail('not_bound');
  checkEngine(proof);
  return {ag,host:'127.0.0.1:'+ag.port};
}

function project(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  try { return fs.statSync(cwd).isDirectory() ? fs.realpathSync(cwd) : null; } catch { return null; }
}

function desktop(row) {
  if (!validId(row?.id) || row.surface !== 'desktop' || row.origin !== 'desktop' ||
      row.privacyScope === 'google_isolated' || row.handedOffTo || row.status === 'handed_off' ||
      row.pendingDesktopReload || row.overwrittenByDesktop) return null;
  const cwd = project(row.workspacePath);
  if (!cwd) return null;
  const needsAction = row.pendingPermissionSummary || row.pendingQuestion || row.pendingFeedbackArtifact ||
    ['question','waiting','approval'].includes(row.status);
  const busy = row.inFlight || row.inFlightClientMessageId || row.turnTelemetry ||
    !['done','interrupted','error'].includes(row.status);
  const state = needsAction ? 'approval' : busy ? 'busy' : 'idle';
  const ts = Number.isSafeInteger(row.updatedAtMs) && row.updatedAtMs > 0 && row.updatedAtMs <= 8640000000000000
    ? new Date(row.updatedAtMs).toISOString() : '';
  return { sessionId:row.id, cwd, state, title:clean(row.title,120), summary:clean(row.summary,300), ts };
}

async function overview(ag) {
  const view = await get(ag,'/api/overview?limit=60');
  checkEngine(view?.host);
  if (view.host.instanceId !== ag.instanceId || !Array.isArray(view.sessions)) fail('not_bound');
  return view;
}

export async function agIndex(agConfig) {
  const {ag} = await verifyAgEndpoint(agConfig);
  const view = await overview(ag);
  const sessions = [], occupied = [];
  for (const raw of view.sessions) {
    const row = desktop(raw);
    if (!row) continue;
    if (row.state !== 'idle') occupied.push({sessionId:row.sessionId,state:row.state});
    sessions.push(row);
  }
  return {ag,sessions,occupied};
}

async function detail(ag,sessionId,cwd) {
  if (!validId(sessionId)) fail('ag_unattached');
  const raw = await get(ag, '/api/sessions/'+sessionId);
  const row = desktop(raw);
  if (!row || row.sessionId !== sessionId) fail('ag_unattached');
  if (cwd !== undefined && row.cwd !== cwd) fail('not_bound');
  return {raw,row};
}

export async function agOwner(agConfig,sessionId) {
  const {ag} = await verifyAgEndpoint(agConfig);
  const {row} = await detail(ag,sessionId);
  return {ag,...row};
}

export async function agHistory(agConfig,sessionId,binding) {
  if (!binding?.cwd || binding.agConfig !== agConfig || binding.sessionId !== sessionId) fail('not_bound');
  const {ag} = await verifyAgEndpoint(agConfig,binding);
  const {raw} = await detail(ag,sessionId,binding.cwd);
  if (!Array.isArray(raw.messages)) return [];
  return raw.messages.filter(m => ['user','assistant'].includes(m?.role) && typeof m.text === 'string')
    .slice(-16).map(m => ({role:m.role,text:clean(m.text,8000)})).filter(m => m.text);
}

// A healthy HTTP probe does not pin a WebSocket to the desktop engine. Validate
// initialize on this exact connection before issuing any session RPC.
async function withDesktop(endpoint,action) {
  const {ag,host} = endpoint;
  const {default:WebSocket} = await import('ws');
  const ws = new WebSocket('ws://'+host+'/acp/ws?surface=desktop', {
    headers:{Authorization:'Bearer '+ag.bearerToken}, agent:false, followRedirects:false,
    maxPayload:2*1024*1024, perMessageDeflate:false, handshakeTimeout:5000,
  });
  let seq = 0;
  let pending;
  const disconnected = () => pending?.reject(error('ag_offline'));
  ws.on('error',disconnected).on('close',disconnected);
  ws.on('message',buf => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { ws.terminate(); return; }
    if (!pending) return;
    if (msg?.method) { pending.observe?.(msg,pending.resolve); return; }
    if (msg?.id !== pending.id) return;
    if (msg.error) pending.reject(error('ag_offline'));
    else pending.resolve(msg.result);
  });
  function call(method,params,{ms=12000,observe,commit}={}) {
    return new Promise((resolve,reject) => {
      if (ws.readyState !== WebSocket.OPEN || pending) return reject(error('ag_offline'));
      const id = ++seq;
      const finish = fn => x => { clearTimeout(timeout); pending = null; fn(x); };
      const timeout = setTimeout(() => pending?.reject(error('ag_offline')),ms);
      pending = {id,observe,resolve:finish(resolve),reject:finish(reject)};
      try {
        const frame = JSON.stringify({jsonrpc:'2.0',id,method,params});
        commit?.();
        ws.send(frame);
      } catch (e) { pending.reject(e?.liveCode ? e : error('ag_offline')); }
    });
  }
  try {
    await new Promise((resolve,reject) => {
      const failOpen = () => reject(error('ag_offline'));
      ws.once('open',resolve).once('error',failOpen).once('close',failOpen);
    });
    const init = await call('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'Dot',version:'1'}});
    if (init?.protocolVersion !== 1 || init.agentCapabilities?._meta?.antigravity?.engine !== 'desktop_rpc')
      fail('ag_update_required');
    return await action(call);
  } finally { ws.terminate(); }
}

export async function newAg({agConfig,cwd,binding,commit}) {
  const target = project(cwd);
  if (!target || typeof commit !== 'function') fail('invalid_request');
  if (binding && (target !== binding.cwd || !validId(binding.sessionId) || agConfig !== binding.agConfig))
    fail('not_bound');
  const endpoint = await verifyAgEndpoint(agConfig,binding);
  // For a bound source, use its own detail even if it fell off the recent page.
  if (binding) {
    await detail(endpoint.ag,binding.sessionId,target);
  } else {
    const view = await overview(endpoint.ag);
    if (!Array.isArray(view.workspaces) || !view.workspaces.some(w => w?.exists && project(w.path) === target))
      fail('ag_unattached');
  }
  return withDesktop(endpoint,async call => {
    const now = await verifyAgEndpoint(agConfig,binding);
    if (now.host !== endpoint.host || now.ag.instanceId !== endpoint.ag.instanceId ||
        now.ag.bearerToken !== endpoint.ag.bearerToken || now.ag.permissionPolicy !== endpoint.ag.permissionPolicy ||
        project(cwd) !== target) fail('not_bound');
    if (binding) await detail(now.ag,binding.sessionId,target);
    let committed = false;
    try {
      const created = await call('session/new',{cwd:target,mcpServers:[]},{
        ms:23000,commit:() => { commit(); committed = true; },
      });
      if (!validId(created?.sessionId) || created.sessionId === binding?.sessionId ||
          project(created.cwd) !== target) fail('unconfirmed');
      const {row} = await detail(now.ag,created.sessionId,target);
      return {sessionId:row.sessionId,cwd:row.cwd};
    } catch (e) {
      if (committed) fail('unconfirmed');
      throw e;
    }
  });
}

function idle({row,raw},requestId) {
  if (row.state === 'approval') fail('ag_approval');
  if (row.state !== 'idle') fail('ag_busy');
  if (raw.acceptedClientMessageIds?.includes(requestId)) fail('duplicate');
}

export async function sendAg({binding,requestId,text,commit}) {
  if (!binding?.cwd || !validId(binding.sessionId) || typeof commit !== 'function' ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId) ||
      typeof text !== 'string' || !text.trim() || text.length > 8192) fail('invalid_request');
  const {agConfig,sessionId,cwd} = binding;
  const endpoint = await verifyAgEndpoint(agConfig,binding);
  idle(await detail(endpoint.ag,sessionId,cwd),requestId);
  return withDesktop(endpoint,async call => {
    const loaded = await call('session/load',{sessionId,cwd,mcpServers:[]});
    if (loaded?.sessionId !== sessionId) fail('ag_unattached');
    const now = await verifyAgEndpoint(agConfig,binding);
    if (now.host !== endpoint.host) fail('not_bound');
    idle(await detail(now.ag,sessionId,cwd),requestId);
    let accepted = false, reply = '';
    function observe(msg,finish) {
      const p = msg.params;
      if (!p || p.sessionId !== sessionId) return;
      if (msg.method === 'ag/prompt_accepted' && p.clientMessageId === requestId &&
          p.engine === 'desktop_rpc') {
        if (p.deduplicated) return finish({deduplicated:true});
        accepted = true;
      }
      if (msg.method === 'session/request_permission' || msg.method === 'elicitation/create')
        return finish({stopReason:'approval_on_owner'});
      if (accepted && msg.method === 'session/update' && p.update?.sessionUpdate === 'agent_message_chunk' &&
          p.update.content?.type === 'text' && typeof p.update.content.text === 'string')
        reply += p.update.content.text.slice(0,Math.max(0,48000-reply.length));
    }
    let committed = false;
    try {
      const result = await call('session/prompt',{
        sessionId,prompt:[{type:'text',text}],_meta:{clientMessageId:requestId},
      },{ms:55000,observe,commit:() => { commit(); committed = true; }});
      if (result?.deduplicated) return {status:'duplicate'};
      if (result?.stopReason === 'approval_on_owner') return {status:'approval_on_owner'};
      if (result?.stopReason === 'cancelled') return {status:'cancelled'};
      if (accepted && result?.stopReason === 'end_turn' && reply.trim()) return {status:'completed',reply};
    } catch (e) { if (!committed) throw e; }
    return {status:'unconfirmed'};
  });
}
