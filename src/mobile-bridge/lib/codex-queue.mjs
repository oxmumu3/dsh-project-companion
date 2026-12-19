// Opt-in Mac adapter for the versioned experimental queue API. A separate
// app-server only observes/enqueues. It never loads or resumes a thread.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { queuePolicy } from './codex-policy.mjs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const run = promisify(execFile);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const supported = new Set(['0.177.1', '0.179.0-alpha.5.1']);
const cli = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex"';
const uid = process.getuid?.();
const baseEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' };
const localOpts = { timeout: 22000, maxBuffer: 256 * 1024, env: baseEnv };
const busy = () => { throw Object.assign(Error('session busy'), { busy: true }); };

async function allowedHome(codexHome, sessionId) {
  if (process.platform !== 'darwin' || typeof sessionId !== 'string' || !UUID.test(sessionId)
      || !codexHome || typeof codexHome !== 'string' || !path.isAbsolute(codexHome)) return null;
  const dir = await fs.realpath(codexHome);
  const stat = await fs.stat(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022)) return null;
  return dir;
}

async function verifiedCli() {
  // Pin a signed executable, never a user-provided wrapper, PATH result or shell command.
  if (!(await fs.lstat(cli)).isFile()) throw Error('missing cli');
  await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, cli], localOpts);
}

async function writer(file) {
  // Verify the one rollout writer and its executable in the same process snapshot.
  // File identifiers avoid both path aliases and exposing open file names or argv.
  const [rollout,binary] = await Promise.all([file,cli].map(name=>fs.lstat(name,{bigint:true})));
  if (!rollout.isFile() || !binary.isFile()) throw Error('missing rollout or cli');
  // Include other processes with a write descriptor for this rollout. A
  // command-name filter here could hide an unexpected second writer.
  const { stdout } = await run('/usr/sbin/lsof', [
    '-nPlO', '-a', '-u', String(uid), '-FpcfauDi', '--', file, cli,
  ], localOpts);
  function matches(entry,stat) {
    const dev=entry.match(/^D(0x[0-9a-f]+|[0-9]+)$/im)?.[1];
    const ino=entry.match(/^i([0-9]+)$/m)?.[1];
    return Boolean(dev && ino && BigInt(dev)===stat.dev && BigInt(ino)===stat.ino);
  }
  let owner;
  for (const group of stdout.split(/(?=^p\d+$)/m)) {
    const [header,...files]=group.split(/(?=^f.+$)/m);
    if (!files.some(e=>/^a[uw]$/m.test(e) && matches(e,rollout))) continue;
    const pid=header.match(/^p(\d+)$/m)?.[1];
    if (owner || !pid || !/^ccodex$/m.test(header) || header.match(/^u(\d+)$/m)?.[1]!==String(uid)
        || !files.some(e=>/^ftxt$/m.test(e) && matches(e,binary))) throw Error('unknown or multiple writers');
    owner=pid;
  }
  if (!owner) throw Error('no verified writer');
  return owner;
}

async function evidence(dir, id, thread, turn) {
  if (!thread || thread.id !== id || thread.sessionId !== id || thread.ephemeral !== false
      || thread.parentThreadId || thread.attachedToThreadId || thread.agentRole || thread.canAcceptDirectInput === false
      || !['vscode', 'cli', 'appServer'].includes(thread.source)
      || !supported.has(thread.cliVersion) || !turn?.id) throw Error('ineligible');
  if (turn.status !== 'completed' || thread.status?.type === 'active') busy();
  if (!turn.items?.some(item => item.type === 'userMessage')) throw Error('no prior user turn');
  const cwd = await fs.realpath(thread.cwd);
  const file = await fs.realpath(thread.path);
  if (!(await fs.stat(cwd)).isDirectory() || !file.startsWith(path.join(dir, 'sessions') + path.sep)
      || !path.basename(file).startsWith('rollout-') || !file.endsWith('-' + id + '.jsonl')) throw Error('wrong file');
  const fd = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022)) throw Error('untrusted file');
    const start = Math.max(0, stat.size - 4 * 1024 * 1024);
    const bytes = Buffer.alloc(stat.size - start);
    if ((await fd.read(bytes, 0, bytes.length, start)).bytesRead !== bytes.length) throw Error('incomplete');
    const lines = bytes.toString().split('\n');
    if (start) lines.shift();
    let context, completed;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      const { type, payload } = JSON.parse(lines[i]);
      if (type === 'event_msg' && payload?.type === 'task_complete' && !completed) completed = payload.turn_id;
      if (type === 'event_msg' && payload?.type === 'task_started' && !completed) busy();
      if (type === 'turn_context') { context = payload; break; }
    }
    // The queue inherits the owner's policy. Do not override or relax it.
    const policy = await queuePolicy(context,cwd,dir,id,thread.cliVersion);
    if (!policy || completed !== turn.id || context?.turn_id !== turn.id ||
        await fs.realpath(context.cwd) !== cwd) throw Error('unverified permissions');
    const root = await fs.stat(cwd,{bigint:true});
    const policyHash = createHash('sha256').update(JSON.stringify([
      dir,id,file,stat.dev,stat.ino,cwd,String(root.dev),String(root.ino),thread.cliVersion,
      context.approval_policy,context.approvals_reviewer,context.sandbox_policy,context.permission_profile, policy.proof,
    ])).digest('hex');
    return { ...policy, policyHash, file, cwd, version:[stat.dev,stat.ino,stat.size,stat.mtimeMs].join(':') };
  } finally { await fd.close(); }
}

function observer(dir) {
  const child = spawn(cli, ['app-server', '--stdio', '--disable', 'daemon_auto_start', '--disable', 'daemon_updates'], {
    stdio: ['pipe','pipe','ignore'], cwd: dir,
    env: { ...baseEnv, HOME: path.basename(dir) === '.codex' ? path.dirname(dir) : dir, CODEX_HOME: dir, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
  });
  let seq = 0, buffer = '', pending;
  function abort() {
    if (pending) pending.finish(false);
    if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
  }
  child.on('error', abort).on('exit', abort);
  child.stdin.on('error', abort);
  child.stdout.setEncoding('utf8').on('error', abort).on('data', data => {
    buffer += data;
    if (buffer.length > 16 * 1024 * 1024) return abort();
    let eol;
    while ((eol = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0,eol);
      buffer = buffer.slice(eol + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { return abort(); }
      if (!message?.method && pending && message.id === pending.id) pending.finish(!message.error, message.result);
    }
  });
  function call(method, params) {
    return new Promise((resolve,reject) => {
      if (pending || child.exitCode !== null || child.killed) return reject(Error('observer unavailable'));
      const id = ++seq;
      const timer = setTimeout(abort, 9000);
      pending = {id, finish(ok,result) {
        clearTimeout(timer);
        pending = null;
        if (ok) resolve(result); else reject(Error('observer request failed'));
      }};
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  return {
    call, close: abort,
    async initialize() {
      const info = await call('initialize',{clientInfo:{name:'dot_queue',version:'1'},capabilities:{experimentalApi:true}});
      const version = info?.userAgent?.split(' ')[0]?.split('/')[1];
      if (!supported.has(version) || !info.codexHome || await fs.realpath(info.codexHome) !== dir) {
        throw Error('mismatched app server');
      }
      child.stdin.write('{"method":"initialized"}\n');
    },
  };
}

function turns(rpc, threadId) {
  // Never pull shell transcripts or inline images just to find the last
  // submitted message. The desktop summary retains client IDs and phases.
  return rpc.call('thread/turns/list',{threadId, limit: 3, sortDirection:'desc', itemsView:'summary',deferImages:true}).then(r => r.data);
}

async function inspect(rpc, dir, id) {
  const {thread} = await rpc.call('thread/read',{threadId:id});
  const [last] = await turns(rpc,id);
  const first = await evidence(dir,id,thread,last);
  const pid = await writer(first.file);
  const queue = await rpc.call('thread/queue/list',{threadId:id,limit:1});
  if (!Array.isArray(queue?.data) || queue.data.length || queue.nextCursor) busy();
  const check = await evidence(dir,id,thread,last);
  if (first.file !== check.file || first.version !== check.version || first.policyHash !== check.policyHash) busy();
  // One Mac grant applies to this process, not all future owners of the thread.
  const scopeKey=createHash('sha256').update(pid+':'+first.policyHash).digest('hex');
  return { ...first, scopeKey, pid, last, thread };
}

export async function inspectCodexQueue({codexHome,sessionId} = {}) {
  let rpc;
  try {
    const dir = await allowedHome(codexHome,sessionId);
    if (!dir) return null;
    await verifiedCli();
    rpc = observer(dir);
    await rpc.initialize();
    const result = await inspect(rpc,dir,sessionId);
    return { cwd:result.cwd, sessionId, ready:true, policy:result.policy, temporary:result.temporary, reviewer:result.reviewer, auxiliary:result.auxiliary, scopeKey:result.scopeKey };
  } catch (e) { return e?.busy ? {busy:true} : null; } finally { rpc?.close(); }
}

// Only explicit, completed user/answer pairs belong in the phone transcript.
// Developer instructions, generated UI preambles and tools remain on the Mac.
const preamble=/^\s*(?:#\s*AGENTS\.md\s+instructions\s+for\b|<(?:app-context|environment_context|permissions\s+instructions|collaboration_mode|codex_apps_client_time_context|multi_agent_role|multi_agent_mode|tools|developer|system|local-command-caveat|turn_aborted|subagent_notification|oai-mem-citation)\b)/iu;

export function codexTranscript(descendingTurns) {
  if (!Array.isArray(descendingTurns)) return [];
  const rows = [];
  for (const turn of descendingTurns.slice(0,10).reverse()) {
    if (turn?.status !== 'completed' || !Array.isArray(turn.items)) continue;
    const inputs = [];
    let final;
    for (const item of turn.items) {
      if (item?.type === 'userMessage' && Array.isArray(item.content)) {
        const text=item.content.filter(p=>p?.type==='text' && typeof p.text==='string' && !preamble.test(p.text))
          .map(p=>p.text.trim()).filter(Boolean).join('\n');
        if (text) inputs.push({role:'user',text});
      } else if (item?.type === 'agentMessage' && item.phase==='final_answer' && typeof item.text==='string') {
        final=item.text.replace(/<oai-mem-citation>[\s\S]*$/u,'').trim();
      }
    }
    if (inputs.length && final) rows.push(...inputs,{role:'assistant',text:final});
  }
  return rows.slice(-20);
}

// The caller validates the live grant before and after this read. The adapter
// additionally requires the same signed writer, policy, project and rollout.
export async function codexHistory(binding) {
  const unbound=()=>{throw Object.assign(Error('not_bound'),{liveCode:'not_bound'});};
  if (!binding || binding.agent!=='codex' || binding.mode!=='queue' ||
      binding.id!=='ext:codex:'+binding.sessionId || !binding.scopeKey) unbound();
  let rpc;
  try {
    const {sessionId,codexHome,cwd,policy,scopeKey}=binding;
    const dir=await allowedHome(codexHome,sessionId);
    if (!dir) unbound();
    await verifiedCli();
    rpc=observer(dir);
    await rpc.initialize();
    const verified=await inspect(rpc,dir,sessionId);
    if (verified.cwd!==cwd || verified.scopeKey!==scopeKey || verified.policy!==policy) unbound();
    const {data}=await rpc.call('thread/turns/list',{
      threadId:sessionId,limit:10,sortDirection:'desc',itemsView:'summary',deferImages:true,
    });
    if (!data?.[0]?.id || data[0].id!==verified.last.id) busy();
    const checked=await evidence(dir,sessionId,verified.thread,data[0]);
    if (checked.version!==verified.version || checked.policyHash!==verified.policyHash ||
        await writer(verified.file)!==verified.pid) unbound();
    return codexTranscript(data);
  } catch (e) {
    if (e?.liveCode) throw e;
    const liveCode=e?.busy?'busy':'owner_unavailable';
    throw Object.assign(Error(liveCode),{liveCode});
  } finally { rpc?.close(); }
}

export async function sendCodexQueue({codexHome,sessionId,cwd,policy='read-only',scopeKey,text,requestId,commit} = {}) {
  let rpc, attempted=false;
  try {
    const dir = await allowedHome(codexHome,sessionId);
    if (!dir || typeof text !== 'string' || !text.trim() || text.length > 8192 || typeof cwd !== 'string'
        || !path.isAbsolute(cwd) || typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)
        || typeof commit !== 'function') return {status:'owner_unavailable'};
    await verifiedCli();
    rpc=observer(dir);
    await rpc.initialize();
    const prior=await inspect(rpc,dir,sessionId);
    if (prior.cwd !== await fs.realpath(cwd) || prior.policy!==policy ||
        (policy!=='read-only' && !scopeKey) || (scopeKey && scopeKey!==prior.scopeKey)) return {status:'owner_unavailable'};
    if (prior.last.items.some(i => i.type==='userMessage' && i.clientId === requestId)) return {status:'unconfirmed'};
    // A failed capability recheck must never lead to a queue write.
    if (commit() === false) return {status:'owner_unavailable'};
    attempted=true;
    const {queuedSubmission:q}=await rpc.call('thread/queue/add',{
      threadId:sessionId, clientUserMessageId:requestId, input:[{type:'text',text}],
    });
    if (!q?.id || q.clientUserMessageId!==requestId || q.input?.length!==1 || q.input[0].text!==text)
      return {status:'unconfirmed'};
    // External owners poll for work. "Queued" alone never proves a model ran.
    const deadline=Date.now()+35000;
    while (Date.now()<deadline) {
      await sleep(700);
      // Other processes may briefly reconstruct a partial turn while it is
      // being written. Poll the same request only, never replay a submission.
      const recent=await turns(rpc,sessionId).catch(()=>[]);
      const target=recent.find(t=>t.items?.some(i=>i.type==='userMessage' && i.clientId===requestId));
      if (!target || target.status!=='completed') continue;
      const users=target.items.filter(i=>i.type==='userMessage');
      if (users.length!==1 || users[0].content?.length!==1 || users[0].content[0].text!==text)
        return {status:'unconfirmed'};
      const reply=target.items.findLast(i=>i.type==='agentMessage' && (i.phase==='final_answer'||i.phase==null))?.text;
      if (typeof reply!=='string' || !reply.trim()) continue;
      // Require the actual task_complete marker for this ID, in the same
      // workspace and with the same restricted permissions as at dispatch.
      const done=await evidence(dir,sessionId,prior.thread,target).catch(()=>null);
      if (!done || done.policyHash!==prior.policyHash) continue;
      if (await writer(done.file)!==prior.pid) return {status:'unconfirmed'};
      return {status:'completed',reply};
    }
    const queued=await rpc.call('thread/queue/list',{threadId:sessionId,limit:10});
    return {status:queued.data?.some(row=>row.id===q.id && row.clientUserMessageId===requestId)?'queued':'unconfirmed'};
  } catch (err) {
    if (attempted) return {status:'unconfirmed'};
    if (err?.liveCode) throw err;
    return {status:err?.busy?'busy':'owner_unavailable'};
  } finally { rpc?.close(); }
}
