// Compare both native policy views. Only accept the actual Codex-managed preset.
// Neither the phone nor a handoff can choose the workspace, roots or reviewer.
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { lstat,realpath } from 'node:fs/promises';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const special=(kind,access)=>({path:{type:'special',value:{kind}},access});
const write=target=>({path:{type:'path',path:target},access:'write'});
const protect=target=>({path:{type:'path',path:target},access:'read',missing_path_behavior:'skip'});

// Not just a prefix or a matching UUID. Never follow a link out of the Codex
// tree, accept a parent directory, or allow another thread's artifact directory.
export async function auxiliaryProof(home,id,target) {
  if (!uuid.test(id) || typeof target!=='string' || !path.isAbsolute(target)) return null;
  const relative=path.relative(home,target);
  const parts=relative.split(path.sep);
  if (parts.length!==5 || parts[0]!=='visualizations' || !/^20\d\d$/.test(parts[1]) ||
      !/^(?:0[1-9]|1[012])$/.test(parts[2]) || !/^(?:0[1-9]|[12]\d|3[01])$/.test(parts[3]) ||
      parts[4]!==id || path.join(home,...parts)!==target) return null;
  try {
    let dir=home;
    const proof=[];
    for(const part of parts) {
      dir=path.join(dir,part);
      const stat=await lstat(dir,{bigint:true});
      if (!stat.isDirectory() || stat.uid!==BigInt(process.getuid()) || (stat.mode&0o022n)) return null;
      proof.push(String(stat.dev)+':'+String(stat.ino));
    }
    if (await realpath(target)!==target) return null;
    return proof.join('/');
  } catch { return null; }
}

export async function queuePolicy(context,cwd,home,id,cliVersion) {
  const p=context?.permission_profile, sandbox=context?.sandbox_policy, rules=p?.file_system?.entries;
  const reviewer=context?.approvals_reviewer;
  if (context?.approval_policy!=='on-request' || !['user','auto_review'].includes(reviewer) ||
      p?.type!=='managed' || p.network!=='restricted' || p.file_system?.type!=='restricted' ||
      !Array.isArray(rules) || !rules.length) return null;
  if (sandbox?.type==='read-only' && reviewer==='user' && [undefined,false].includes(sandbox.network_access) &&
      rules.every(r=>['read','none'].includes(r?.access))) return {policy:'read-only'};
  if (sandbox?.type!=='workspace-write' || !path.isAbsolute(cwd) || cwd!==context.cwd ||
      !path.isAbsolute(home) || /[\p{Cc}\p{Cf}]/u.test(cwd+home) ||
      cwd==='/' || cwd==='/private/tmp' || cwd===home ||
      home.startsWith(cwd+'/') || cwd.startsWith(home+'/')) return null;
  const noTmp=sandbox.exclude_tmpdir_env_var, noSlash=sandbox.exclude_slash_tmp;
  const roots=sandbox.writable_roots;
  if (roots!==undefined && (!Array.isArray(roots) || roots.length!==1)) return null;
  const auxiliary=roots?.[0];
  const proof=roots?await auxiliaryProof(home,id,auxiliary):null;
  if (roots && !proof) return null;
  if (typeof noTmp!=='boolean' || typeof noSlash!=='boolean' ||
      !same(sandbox,{type:'workspace-write',network_access:false,exclude_tmpdir_env_var:noTmp,
        exclude_slash_tmp:noSlash,...(roots?{writable_roots:[auxiliary]}:{})})) return null;
  const entries=[
    special('root','read'),write(cwd),
    ...(!noSlash?[special('slash_tmp','write')]:[]),
    ...(!noTmp?[special('tmpdir','write')]:[]),
    ...(auxiliary?[write(auxiliary)]:[]),
  ];
  // Codex sometimes expands its own working directory and .codex protection
  // twice. Permit duplicate restrictions, never an extra write target.
  if (auxiliary && same(rules[entries.length],write(cwd))) entries.push(write(cwd));
  entries.push(...['.git','.agents','.codex','.aws'].map(name=>protect(path.join(cwd,name))));
  if (auxiliary && same(rules[entries.length],protect(path.join(cwd,'.codex'))))
    entries.push(protect(path.join(cwd,'.codex')));
  const exact=entries=>same(p,{type:'managed',network:'restricted',file_system:{type:'restricted',entries}});
  if (!exact(entries)) {
    // Desktop's second native shape protects both roots. Match the complete
    // ordered profile, including the per-thread visualization root. Never
    // normalize away an unfamiliar write target or a missing protection.
    // The signed 0.179 desktop also emits the two-root profile with user
    // approval. The original reviewer remains part of the grant fingerprint.
    if (!auxiliary || !proof || noSlash || noTmp ||
        (reviewer!=='auto_review' && cliVersion!=='0.179.0-alpha.5.1')) return null;
    const desktop = [
      special('root','read'),write(cwd),write(auxiliary),
      special('slash_tmp','write'),special('tmpdir','write'),
      ...['.git','.agents','.codex','.aws'].flatMap(name=>[
        protect(path.join(cwd,name)),protect(path.join(auxiliary,name))
      ]),
    ];
    if (!exact(desktop)) return null;
  }
  const temporary=[...(!noSlash?['/tmp']:[]),...(!noTmp?['Codex 的 TMPDIR']:[])].join('、');
  return {policy:'workspace-write',temporary,reviewer,auxiliary,proof};
}

export function queueNotice({policy,temporary,reviewer,auxiliary}) {
  if (policy==='read-only') return '沿用只读权限。';
  if (policy!=='workspace-write' || typeof temporary!=='string' || !['user','auto_review'].includes(reviewer)) return null;
  return ['手机指令可让 Codex 在该工作区执行命令、改动或删除文件。',
    auxiliary?'可写入本会话的可视化目录 '+auxiliary:'',
    temporary?'还可写入原有临时目录 '+temporary+'。':'不额外开放临时目录。',
    reviewer==='auto_review'?'原会话使用 Codex 自动审核，操作可能无需你逐项确认。':'需要审批的操作仍由你在 Codex 处理。',
    '网络受限。已排队的消息可能稍后执行，断开连接不会撤回。'].filter(Boolean).join('\n');
}
