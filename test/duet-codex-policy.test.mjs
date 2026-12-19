import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {queuePolicy,queueNotice} from '../src/mobile-bridge/lib/codex-policy.mjs';
import {createLiveDesk} from '../src/mobile-bridge/lib/live-desk.mjs';
import {activeGrant} from '../src/mobile-bridge/lib/live-session.mjs';

function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-codex-policy-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const cwd=path.join(root,'project'),home=path.join(root,'codex'),id=randomUUID();
  const auxiliary=path.join(home,'visualizations','2026','12','12',id);
  fs.mkdirSync(cwd);
  fs.mkdirSync(auxiliary,{recursive:true});
  function create(aux=false) {
    const sandbox_policy={type:'workspace-write',network_access:false,exclude_tmpdir_env_var:false,exclude_slash_tmp:false};
    if(aux)sandbox_policy.writable_roots=[auxiliary];
    const entries=[
      {path:{type:'special',value:{kind:'root'}},access:'read'},
      {path:{type:'path',path:cwd},access:'write'},
      {path:{type:'special',value:{kind:'slash_tmp'}},access:'write'},
      {path:{type:'special',value:{kind:'tmpdir'}},access:'write'},
      ...(aux?[{path:{type:'path',path:auxiliary},access:'write'},{path:{type:'path',path:cwd},access:'write'}]:[]),
      ...['.git','.agents','.codex','.aws',...(aux?['.codex']:[])].map(k=>({
        path:{type:'path',path:path.join(cwd,k)},access:'read',missing_path_behavior:'skip',
      })),
    ];
    return {cwd,sandbox_policy,approval_policy:'on-request',approvals_reviewer:aux?'auto_review':'user',
      permission_profile:{type:'managed',network:'restricted',file_system:{type:'restricted',entries}}};
  }
  const inspect=context=>queuePolicy(context,cwd,home,id);
  return {root,cwd,home,id,auxiliary,create,inspect};
}

test('known native write profiles, exact reviewer and complete Mac notice',async t=>{
  const {create,inspect,auxiliary}=fixture(t);
  const user=await inspect(create()),auto=await inspect(create(true));
  assert.equal(user.policy,'workspace-write');
  assert.match(queueNotice(user),/删除文件/);
  assert.match(queueNotice(user),/TMPDIR/);
  assert.match(queueNotice(user),/仍由你/);
  assert.equal(auto.policy,'workspace-write');
  assert.match(queueNotice(auto),/自动审核/);
  assert.ok(queueNotice(auto).includes(auxiliary));
  assert.equal(queueNotice({policy:'workspace-write'}),null);
  const noTemp=create();
  noTemp.sandbox_policy.exclude_tmpdir_env_var=true;
  noTemp.sandbox_policy.exclude_slash_tmp=true;
  noTemp.permission_profile.file_system.entries.splice(2,2);
  assert.equal((await inspect(noTemp)).temporary,'');
});

test('reject unexpected root, scope widening, lost protection, mixed policy views and unknown reviewer',async t=>{
  const {create,inspect}=fixture(t);
  for(const mutate of [
    x=>x.approval_policy='never',x=>x.approvals_reviewer='unknown',
    x=>x.sandbox_policy.type='danger-full-access',x=>x.sandbox_policy.network_access=true,
    x=>x.permission_profile.network='enabled',x=>x.permission_profile.type='unmanaged',
    x=>x.sandbox_policy.writable_roots=['/'],x=>x.sandbox_policy.exclude_slash_tmp=true,
    x=>x.permission_profile.file_system.entries.pop(),x=>x.permission_profile.file_system.entries[1].path.path='/',
    x=>x.permission_profile.file_system.entries[0].access='write',x=>x.cwd='/',
    x=>x.permission_profile.file_system.entries.at(-2).access='write',
    x=>x.permission_profile.file_system.entries[3].path.value.kind='root',
    x=>x.permission_profile.file_system.type='unrestricted',x=>x.sandbox_policy.unrecognized=true,
  ]) {
    const sample=create();
    mutate(sample);
    assert.equal(await inspect(sample),null,String(mutate));
  }
});

test('visualization directory belongs only to the same thread and must be a safe real path',async t=>{
  const {create,inspect,cwd,home,id,auxiliary}=fixture(t);
  const sample=create(true);
  assert.equal(await queuePolicy(sample,cwd,home,randomUUID()),null);
  const proof=(await inspect(sample)).proof;
  fs.renameSync(auxiliary,auxiliary+'-old');
  assert.equal(await inspect(sample),null);
  fs.symlinkSync(cwd,auxiliary,'dir');
  assert.equal(await inspect(sample),null);
  fs.unlinkSync(auxiliary);
  fs.mkdirSync(auxiliary);
  assert.notEqual((await inspect(sample)).proof,proof);
  fs.chmodSync(auxiliary,0o770);
  assert.equal(await inspect(sample),null);
});

test('change of owner, revocation or denial while Mac dialog is open never issues a grant',async t=>{
  const {root,cwd,home,id}=fixture(t);
  const session={id:'ext:codex:'+id,agent:'codex',sessionId:id};
  for (const action of ['replace','revoke','deny','accept']) {
    let scopeKey='a'.repeat(64);
    const token=randomUUID();
    const desk=createLiveDesk({stateDir:root,codexHome:home,getToken:()=>token,
      inspect:async()=>({sessionId:id,ready:true,cwd,policy:'workspace-write',temporary:'',reviewer:'user',scopeKey}),
      confirm:async()=>{
        if(action==='replace')scopeKey='b'.repeat(64);
        if(action==='revoke')await desk.link(session,'revoke');
        return action!=='deny';
      }});
    const grant=await desk.link(session,'authorize');
    assert.equal(grant.ok,action==='accept');
    assert.equal(Boolean(activeGrant(root,token,session.id)),action==='accept');
    if(action==='accept'){
      assert.equal((await desk.link(session,'check')).status,'ready');
      scopeKey='c'.repeat(64);
      assert.equal((await desk.link(session,'check')).status,'available');
      await desk.link(session,'revoke');
      assert.equal(Boolean(activeGrant(root,token,session.id)),false);
    }
  }
});

test('the active desktop layout protects each special directory under both exact roots',async t=>{
  const {create,inspect,auxiliary,cwd,home,id}=fixture(t);
  const sample=create(true);
  const e=sample.permission_profile.file_system.entries;
  const rules=sample.permission_profile.file_system.entries=[e[0],e[1],e[4],e[2],e[3],
    ...['.git','.agents','.codex','.aws'].flatMap(name=>[cwd,auxiliary].map(base=>({
      path:{type:'path',path:path.join(base,name)},access:'read',missing_path_behavior:'skip'
    })))];
  const check=await inspect(sample);
  assert.equal(check.policy,'workspace-write');assert.equal(check.auxiliary,auxiliary);
  const manual=structuredClone(sample);
  manual.approvals_reviewer='user';
  const version='0.179.0-alpha.5.1';
  const allowed=await queuePolicy(manual,cwd,home,id,version);
  assert.equal(allowed.reviewer,'user');
  assert.match(queueNotice(allowed),/仍由你/);
  for (const v of ['0.177.1','0.179.0-alpha.5.2','']) {
    assert.equal(await queuePolicy(manual,cwd,home,id,v),null);
  }
  manual.permission_profile.file_system.entries.pop();
  assert.equal(await queuePolicy(manual,cwd,home,id,version),null);
  assert.equal(await queuePolicy(sample,cwd,home,randomUUID()),null);
  for(let i=0;i<rules.length;i++){
    const missing=structuredClone(sample);
    missing.permission_profile.file_system.entries.splice(i,1);
    assert.equal(await inspect(missing),null,'missing guard '+i);
    const changed=structuredClone(sample);
    changed.permission_profile.file_system.entries[i].access=rules[i].access==='read'?'write':'read';
    assert.equal(await inspect(changed),null,'changed access '+i);
  }
  for (const mutate of [
    x=>x.approvals_reviewer='user',x=>x.sandbox_policy.network_access=true,
    x=>x.permission_profile.file_system.entries.push({path:{type:'path',path:home},access:'write'}),
    x=>x.permission_profile.file_system.entries[6].path.path=path.join(cwd,'.git'),
    x=>x.permission_profile.file_system.entries[2].path.path=path.dirname(auxiliary)
  ]) {
    const copy=structuredClone(sample);mutate(copy);assert.equal(await inspect(copy),null)
  }
});
