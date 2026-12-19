// Only the Mac owner can bind a live session. A handoff file is never authority.
import { sendCodexQueue } from './codex-queue.mjs';
import { sendAg } from './ag-live.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeForMobileMarkdown } from './dot-store.mjs';
import { sanitizeCrossAgentText } from './cross-agent-activity.mjs';
import { atomicWriteJson, computeTokenFingerprint } from './config.mjs';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { liveCode: code }); };
const validId = /^[a-zA-Z0-9_-]{1,120}$/;
const bindingPath = (root, id) => path.join(root,'live-bindings',hash(id)+'.json');
function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 65536) fail('not_bound');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
// Not reachable over HTTP. Binding expires even if Dot is restarted. No credentials copied.
export function grantSession({stateDir, bearerToken, agent, sessionId, cwd, agPolicy, agFingerprint, instanceId, agConfig, codexHome, mode, policy, scopeKey, minutes=60}) {
  if (!['codex','antigravity'].includes(agent) || typeof sessionId!=='string' || !validId.test(sessionId) || !bearerToken
      || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) fail('invalid_binding');
  const id = 'ext:'+agent+':'+sessionId;
  const binding = { id, agent, sessionId, cwd:fs.realpathSync(cwd), expires: Date.now()+60000*minutes,
    fingerprint:computeTokenFingerprint(bearerToken), nonce:crypto.randomUUID() };
  if (agent === 'codex' && mode === 'queue') {
    if (!path.isAbsolute(codexHome) || !['read-only','workspace-write'].includes(policy) ||
        typeof scopeKey!=='string' || !/^[a-f0-9]{64}$/.test(scopeKey)) fail('not_bound');
    Object.assign(binding,{mode,codexHome,policy,scopeKey});
  } else if (agent === 'antigravity' && path.isAbsolute(agConfig) && instanceId &&
      ['manual','read_only_auto','auto_all'].includes(agPolicy) && /^[0-9a-f]{64}$/.test(agFingerprint)) {
    Object.assign(binding,{agConfig,instanceId,agFingerprint,agPolicy});
  } else fail('not_bound');
  atomicWriteJson(bindingPath(stateDir,id),binding);
  return {id,expires:binding.expires};
}
export function revokeSession(stateDir,id) { fs.rmSync(bindingPath(stateDir,id),{force:true}); }
function authorize(root,token,id) {
  try {
    const b=privateFile(bindingPath(root,id));
    if (b.id!==id || !['codex','antigravity'].includes(b.agent) || id!=='ext:'+b.agent+':'+b.sessionId
        || b.fingerprint!==computeTokenFingerprint(token) || !(b.expires>Date.now())) fail('not_bound');
    if (b.agent==='codex' && b.mode!=='queue') fail('not_bound');
    return b;
  } catch { fail('not_bound'); }
}
export function activeGrant(root,token,id) {
  try { return authorize(root,token,id); } catch { return null; }
}
export function beginReceipt(root,key,digest) {
  const file=path.join(root,'live-receipts',hash(key)+'.json');
  const previous=fs.existsSync(file) ? privateFile(file) : null;
  if (previous && previous.digest!==digest) fail('request_id_reused');
  let committed=false;
  return {
    previous,
    get committed() {return committed;},
    commit() {
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      fs.writeFileSync(file,JSON.stringify({status:'unconfirmed',digest}),{mode:0o600,flag:'wx'});
      committed=true;
    },
    complete(status,sessionId) {
      if (committed) atomicWriteJson(file,{status,digest,sessionId});
    },
  };
}

// Persist a receipt before dispatch. Unknown outcomes after a crash are never auto-replayed.
export function createLiveSender(stateDir,getToken,{codex=sendCodexQueue,antigravity=sendAg}={}) {
  const busy=new Set();
  return async (id,body) => {
    let receipt;
    try {
      const b=authorize(stateDir,getToken(),id);
      const {requestId,text}=body??{};
      if (typeof requestId!=='string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)
          || typeof text!=='string' || !text.trim() || text.length>8192) fail('invalid_request');
      receipt=beginReceipt(stateDir,id+'|'+requestId,hash(text));
      if (receipt.previous) {
        const {status}=receipt.previous;
        return {ok:status==='completed',status,duplicate:true};
      }
      if (busy.has(id)) fail('busy');
      busy.add(id);
      try {
        const check=()=>{
          if (authorize(stateDir,getToken(),id).nonce!==b.nonce) fail('not_bound');
        };
        const commit=()=>{ check(); receipt.commit(); };
        const {status,reply}=b.agent==='codex'
          ? await codex({...b,text,requestId,commit})
          : await antigravity({binding:b,text,requestId,commit});
        if (!receipt.committed && status==='completed') fail('unconfirmed');
        receipt.complete(status);
        check();
        const safeReply=status==='completed' && typeof reply==='string'
          ? sanitizeCrossAgentText(sanitizeForMobileMarkdown(reply),'',48000) : null;
        return {ok:status==='completed',status,...(safeReply?{reply:safeReply}:{})};
      } finally { busy.delete(id); }
    } catch (err) {
      // A revoked grant can hide the reply, but it cannot undo a dispatch.
      return {ok:false,status:receipt?.committed?'unconfirmed':(err?.liveCode || 'owner_unavailable')};
    }
  };
}
