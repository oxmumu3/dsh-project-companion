// Connecting from a paired phone never grants itself permission. Authored history
// is only a lookup key. The owner and workspace must be resolved independently.
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { sanitizeCrossAgentText } from './cross-agent-activity.mjs';
import { agIndex, agOwner, agHistory, newAg } from './ag-live.mjs';
import { sanitizeForMobileMarkdown } from './dot-store.mjs';
import { queueNotice } from './codex-policy.mjs';
import { inspectCodexQueue, codexHistory } from './codex-queue.mjs';
import { grantSession, revokeSession, activeGrant, createLiveSender, beginReceipt } from './live-session.mjs';

const result = status => ({ok:['ready','completed','available','revoked'].includes(status),status});
const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const approval = `on run argv
set requestText to item 1 of argv
set choice to display dialog requestText with title "Dot · 连接原会话" buttons {"拒绝", "允许一小时"} default button 1 cancel button 1 giving up after 55
if gave up of choice then return "denied"
if button returned of choice is "允许一小时" then return "accept"
return "denied"
end run`;

export function confirmOnMac({agent,sessionId,cwd,policy,temporary,reviewer,auxiliary,agPolicy,createNew=false}) {
  if (process.platform!=='darwin' || !valid.test(sessionId)) return false;
  const title=agent==='codex'?'Codex':'AG Mobile';
  const safety=agent==='antigravity'?({auto_all:'当前 AG Mobile 为自动允许，操作可能无需另行确认。',manual:'操作需在原端确认。',read_only_auto:'当前 AG Mobile 自动允许只读操作。'})[agPolicy]:queueNotice({policy,temporary,reviewer,auxiliary});
  if (!safety) return false;
  const question=createNew?'允许已配对手机在同一项目新建 AG 会话并读写一小时吗？'
    :'允许已配对手机查看并继续这条 '+title+' 会话一小时吗？';
  const message=[question, (createNew?'来源会话 ':'会话编号 ')+sessionId,
    '工作区 '+cwd.replace(/[\p{Cc}\p{Cf}]/gu,' '),safety,'手机可查看回复。只在你刚刚发起连接时允许。'].join('\n');
  return new Promise(resolve=>{
    const child=spawn('/usr/bin/osascript',['-e',approval,'--',message],{stdio:['ignore','pipe','ignore'],timeout:59000});
    let output='';
    child.stdout.on('data',data=>{output+=data.toString();});
    child.once('error',()=>resolve(false));
    child.once('close',code=>resolve(code===0 && output.trim()==='accept'));
  });
}

const errorResult = e => result(e?.liveCode || 'owner_unavailable');
const fingerprint = token => crypto.createHash('sha256').update(token).digest('hex');
const fail = liveCode => { throw Object.assign(Error(liveCode), {liveCode}); };
const sameOwner = (a,b) => Boolean(a && b && ['sessionId','cwd','instanceId','agPolicy','agFingerprint',
  'policy','scopeKey','codexHome'].every(k=>a[k]===b[k]));

export function parseLiveSession(id) {
  const [prefix,agent,sessionId,...rest]=String(id).split(':');
  if (prefix!=='ext' || !['codex','antigravity'].includes(agent) || rest.length || !valid.test(sessionId)) return null;
  return {id,agent,sessionId};
}

export function createLiveDesk({stateDir,getToken,codexHome,agConfig=path.join(process.env.AG_MOBILE_STATE_DIR ||
    path.join(os.homedir(),'.gemini','ag-mobile-bridge'),'config.json'),confirm=confirmOnMac,
    inspect=inspectCodexQueue,resolveAg=agOwner,listAg=agIndex,openAg=newAg,readAg=agHistory,
    readCodex=codexHistory,senders,now=Date.now}) {
  const sender=createLiveSender(stateDir,getToken,senders);
  let promptOpen=false, nextPrompt=0, revokeEpoch=0;

  async function attachedAg() {
    try {
      const {sessions}=await listAg(agConfig);
      return sessions.map(({sessionId,cwd,title,summary,ts,state})=>({
        agent:'antigravity', sessionId, ts:ts || new Date(now()).toISOString(),
        workspace:sanitizeCrossAgentText(path.basename(cwd),'工作区',100),
        title:title || 'AG Mobile · '+sessionId.slice(0,8),
        status:state==='approval'?'waiting':state==='busy'?'running':'done',
        summary:summary || (state==='approval'?'原会话在等你确认。':state==='busy'?'原会话仍在处理。':'可在这里连接电脑上的会话。')
      }));
    } catch { return []; }
  }

  async function owner({agent,sessionId}) {
    if (!valid.test(sessionId)) fail('invalid_request');
    if (agent==='codex' && codexHome) {
      const info=await inspect({codexHome,sessionId});
      if (info?.ready && ['read-only','workspace-write'].includes(info.policy) && info.scopeKey &&
          info.sessionId===sessionId) return {...info,codexHome,mode:'queue'};
      if (info?.busy) fail('busy');
    }
    if (agent==='antigravity') {
      const {ag,cwd,state,sessionId:sid}=await resolveAg(agConfig,sessionId);
      if (sid!==sessionId || !cwd || !path.isAbsolute(cwd)) fail('ag_unattached');
      if (state!=='idle') fail(state==='approval'?'ag_approval':'ag_busy');
      return {sessionId,cwd,agConfig,instanceId:ag.instanceId,agPolicy:ag.permissionPolicy,
        agFingerprint:fingerprint(ag.bearerToken)};
    }
    fail('owner_unavailable');
  }
  async function ask(session,target,createNew,token,epoch) {
    if (promptOpen || now()<nextPrompt) fail('busy');
    promptOpen=true;
    let allowed=false;
    try {
      allowed=await confirm({...target,agent:session.agent,createNew});
      if (!allowed) fail('denied');
      const current=await owner(session);
      if (!sameOwner(current,target) || token!==getToken() || epoch!==revokeEpoch) fail('not_bound');
    } finally { promptOpen=false; nextPrompt=allowed ? 0 : now()+10000; }
  }
  async function link(session,action) {
    const {id,agent}=session;
    if (action==='revoke') { revokeEpoch++; revokeSession(stateDir,id); return result('revoked'); }
    if (!['check','authorize'].includes(action)) return result('invalid_request');
    try {
      const token=getToken(), epoch=revokeEpoch;
      const target=await owner(session);
      if (epoch!==revokeEpoch || token!==getToken()) return result('not_bound');
      if (sameOwner(activeGrant(stateDir,token,id),target)) return result('ready');
      if (action==='check') return result('available');
      await ask(session,target,false,token,epoch);
      if (epoch!==revokeEpoch || token!==getToken()) return result('not_bound');
      grantSession({...target,stateDir,bearerToken:token,agent});
      return result('ready');
    } catch (e) { return errorResult(e); }
  }

  async function history({id,agent,sessionId}) {
    const token=getToken(), b=activeGrant(stateDir,token,id);
    if (!b) return result('not_bound');
    try {
      const rows=agent==='codex'?await readCodex(b):await readAg(agConfig,sessionId,b);
      if (activeGrant(stateDir,getToken(),id)?.nonce!==b.nonce) return result('not_bound');
      const messages=rows.filter(m=>['user','assistant'].includes(m.role) && typeof m.text==='string')
        .slice(-20).map(m=>({role:m.role,text:sanitizeCrossAgentText(sanitizeForMobileMarkdown(m.text),'',12000)}))
        .filter(m=>m.text);
      return {...result('ready'),messages};
    } catch(e) { return errorResult(e); }
  }

  async function create(session,body) {
    const {agent,id}=session;
    const {requestId}=body??{};
    if (agent!=='antigravity' || typeof requestId!=='string' || !valid.test(requestId)) return result('invalid_request');
    const token=getToken(), epoch=revokeEpoch, binding=activeGrant(stateDir,token,id);
    if (!binding) return result('not_bound');
    const check=()=>{
      if (activeGrant(stateDir,getToken(),id)?.nonce!==binding.nonce || epoch!==revokeEpoch) fail('not_bound');
    };
    let receipt;
    try {
      receipt=beginReceipt(stateDir,id+'|new|'+requestId,fingerprint(id));
      if (receipt.previous) {
        const {status,sessionId}=receipt.previous;
        return {...result(status),sessionId,duplicate:true};
      }
      const target=await owner(session);
      if (!sameOwner(binding,target)) fail('not_bound');
      await ask(session,target,true,token,epoch);
      const created=await openAg({agConfig,cwd:target.cwd,binding,commit:()=>{check();receipt.commit();}});
      if (!receipt.committed || created.cwd!==target.cwd || !valid.test(created.sessionId) ||
          created.sessionId===session.sessionId) fail('unconfirmed');
      const newTarget=await owner({agent,sessionId:created.sessionId});
      check();
      if (!sameOwner({...target,sessionId:created.sessionId},newTarget)) fail('unconfirmed');
      grantSession({...newTarget,stateDir,bearerToken:token,agent});
      receipt.complete('ready',created.sessionId);
      return {...result('ready'),sessionId:created.sessionId};
    } catch(e) { return receipt?.committed ? result('unconfirmed') : errorResult(e); }
  }
  function send({id,agent},body) {
    const grant=activeGrant(stateDir,getToken(),id);
    if (!grant || (agent==='antigravity' ? !agConfig || grant.agConfig!==agConfig
        : !codexHome || grant.codexHome!==codexHome)) return result('not_bound');
    return sender(id,body);
  }
  return {link,send,history,create,attachedAg};
}
