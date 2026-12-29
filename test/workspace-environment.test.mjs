import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as projects from '../src/project-catalog.js';
import { createWorkspaceAccess } from '../src/workspace-access.js';
import { createConnectorLedger } from '../src/mobile-bridge/lib/connector-ledger.mjs';
import { readDomain } from '../src/mobile-bridge/lib/dsh-storage.mjs';

function fixture(t) {
  const dshHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-workspace-')));
  t.after(() => fs.rmSync(dshHome, { recursive: true, force: true }));
  const root = path.join(dshHome, 'main'), other = path.join(dshHome, 'other');
  for (const dir of [root, other]) fs.mkdirSync(dir);
  const stamp = new Date().toISOString();
  const grant = { id:projects.projectPublicId(root), workspaceId:'w', root, grantedAt:stamp };
  const profile = { version:1, revision:'existing', grants:[grant], updatedAt:stamp };
  const domain = 'project_companion_workspace_access';
  readDomain(dshHome, domain).write(profile);
  const grantBytes = () => fs.readFileSync(path.join(dshHome, 'storages', domain + '.json'));
  const workspace = { title:'Demo', sessionIds:['s'], createdAt:1, updatedAt:1 };
  const v2 = { unit:{name:'workspace',version:2}, global:{initialized:true,workspaceIds:['w']},
    tables:{workspaces:{w:{...workspace,path:root}}} };
  const v3 = { ...structuredClone(v2), unit:{name:'workspace',version:3},
    tables:{workspaces:{w:{...workspace,defaultEnvironmentId:'e'}},
      environments:{e:{resources:[{kind:'dir',path:root},{kind:'dir',path:other}], createdAt:1, updatedAt:1}}} };
  const bridge = (data) => {
    fs.writeFileSync(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify(data));
    return createConnectorLedger({dshHome}).authorizedWorkspaces();
  };
  return { root, other, grant, profile, v2, v3, bridge, grantBytes };
}

// The SDK exposes prototype getters, not enumerable properties on the workspace.
function registry(data) {
  const { workspaces, environments } = data.tables;
  const list = () => Object.entries(workspaces).map(([id, row]) => Object.create({
    get id(){return id;}, get title(){return row.title;}, get sessionIds(){return row.sessionIds;},
    ...(environments ? { defaultEnvironmentId:row.defaultEnvironmentId } : { path:row.path }),
  }));
  return { list, ...(environments && { environments:{
    get(id){return environments[id] && {id,...environments[id]};},
    mainDirectory(id){return environments[id].resources[0].path;},
  } }) };
}

test('bridge resolves the same v2 grant after v3 cold start and never adds secondary roots', t => {
  const { v2, v3, bridge, grant, grantBytes } = fixture(t);
  const bytes = grantBytes();
  assert.deepEqual(bridge(v2), [{ ...grant, label:'Demo' }]);
  assert.deepEqual(bridge(v3), [{ ...grant, label:'Demo' }]);
  assert.deepEqual(grantBytes(), bytes);
});

test('desktop v3 catalog keeps v2 identity, revision and session membership, then rejects stale scope', async t => {
  const { v2, v3, root, profile, grant } = fixture(t);
  let host = registry(v2);
  const catalog = projects.createProjectCatalog({readRegistered:() => projects.readWorkspaceRegistry(host)});
  const access = createWorkspaceAccess({catalog,store:{get:async()=>profile}});
  const before = await access.list(), captured = await access.capture();
  host = registry(v3);
  assert.deepEqual(await access.list(), before);
  assert.deepEqual((await access.capture()).grants, [{id:grant.id, workspaceId:'w', root, label:'Demo',sessionIds:['s']}]);
  assert.equal(access.authorizeSync(captured), true);
  const scope = {workspaceId:'w', projectRoot:root, sessionId:'s'};
  assert.equal(catalog.authorizeRegisteredCoordinationSync(scope), true);
  v3.tables.workspaces.w.sessionIds = [];
  assert.equal(catalog.authorizeRegisteredCoordinationSync(scope), false);
  assert.equal(access.authorizeSync(captured), false);
  v3.tables.workspaces.w.sessionIds = ['s'];
  v3.tables.environments.e.resources.reverse();
  assert.equal(access.authorizeSync(captured), false);
  assert.equal(catalog.authorizeRegisteredCoordinationSync(scope), false);
  await assert.rejects(access.capture(), /WORKSPACE_CATALOG_CHANGED/);
});

test('v3 fails closed on stale, missing, remote, malformed or ambiguous directory identities', t => {
  const { v3, bridge, root, grantBytes } = fixture(t);
  const bytes = grantBytes();
  for (const mutate of [
    data=>{data.tables.environments.e.resources.reverse();},
    data=>{data.tables.environments.e.resources[0].kind='remote';},
    data=>{data.tables.environments.e.resources[1].kind='unknown';},
    data=>{data.tables.environments.e.resources[1].path=root;},
    data=>{data.tables.environments.e.resources[0].path='relative';},
    data=>{data.tables.environments.e.resources=[];},
    data=>{data.tables.workspaces.w.defaultEnvironmentId='missing';},
    data=>{data.tables.workspaces.w.defaultEnvironmentId='constructor';},
    data=>{data.tables.workspaces.x={...data.tables.workspaces.w,defaultEnvironmentId:'e2'};
      data.tables.environments.e2=data.tables.environments.e;data.global.workspaceIds.push('x');},
  ]) {
    const data = structuredClone(v3);
    mutate(data);
    assert.deepEqual(bridge(data), [], String(mutate));
    const catalog = projects.createProjectCatalog({readRegistered:()=>projects.readWorkspaceRegistry(registry(data))});
    assert.equal(catalog.authorizeRegisteredCoordinationSync({workspaceId:'w',projectRoot:root,sessionId:'s'}), false, String(mutate));
  }
  for (const mutate of [
    data=>{data.unit.version=4;data.tables.workspaces.w.path=root;},
    data=>{data.global.workspaceIds=[];},
    data=>{delete data.tables.environments;data.tables.workspaces.w.path=root;},
    data=>{data.tables.workspaces.w.path=root;data.tables.workspaces.w.defaultEnvironmentId='missing';},
  ]) {
    const data = structuredClone(v3); mutate(data);
    assert.deepEqual(bridge(data), [], String(mutate));
  }
  assert.deepEqual(grantBytes(), bytes);
});

import { createCoordinator, effectiveCwd } from '../src/coordination.js';

test('the host execution selection takes precedence over an identical local directory', () => {
  const agent = {session:{header:{cwd:'/work/demo'}}};
  const service = {get:()=>'/work/demo',host:()=>({id:'remote',cwd:'/work/demo'})};
  const ctx = {get:()=>service};
  assert.equal(effectiveCwd(ctx, agent), null);
  service.host = () => undefined;
  assert.equal(effectiveCwd(ctx, agent), '/work/demo');
});

function coordination(t, mode) {
  const { v3, root, other } = fixture(t);
  v3.tables.workspaces.w.sessionIds = [];
  const caller = {id:'origin',session:{header:{cwd:other}}};
  const host = registry(v3);
  let created, sent = 0, guessed = 0;
  host.resolveByPath = () => { guessed++; return undefined; };
  const project = {id:'public',label:'Demo',root,sessionIds:[],workspaceId:'w'};
  const live = new Map([[caller.id, caller]]);
  const services = {
    workspaceRegistry:host,
    agents:{get:id=>live.get(id)},
    agentPresets:{mount:()=>{}},
    sessionController:{async create(request) {
      created = request;
      const id = request.sessionId;
      const target = {id,session:{header:{cwd:root}},status:'idle',followup(){sent++;}};
      live.set(id,target);
      if (mode !== 'unattached') v3.tables.workspaces.w.sessionIds.push(id);
      if (mode === 'moved') v3.tables.environments.e.resources.reverse();
      if (mode === 'remote') services.workingDirectory = {get:()=>root,host:()=>({id:'other',cwd:root})};
      return {sessionId:id};
    }},
  };
  const ctx = {get:name=>services[name],effect(){}};
  const service = {act:async()=>{},coordinationTarget:async()=>project,canCoordinate:()=>true};
  const coordinate = createCoordinator({ctx,service,owner:agent=>({sessionId:agent.id,cwd:agent.session.header.cwd}),liveAgents:()=>[...live.values()]});
  return {run:()=>coordinate(caller,{userRequested:true,task:'Inspect synthetic fixture',project:project.id}),project,v3,report:()=>({created,sent,guessed})};
}

test('v3 cold sessions use only workspaceId, with host-owned attachment and no by-path lookup', async t => {
  const f = coordination(t);
  const result = await f.run();
  assert.equal(result.status, 'accepted', result.text);
  const {created,sent,guessed} = f.report();
  assert.equal(created.workspaceId, 'w');
  assert.equal(Object.hasOwn(created,'cwd'), false);
  assert.equal(sent,1);
  assert.equal(guessed,0);
});

test('v3 rejects identity mismatch and duplicate roots before creating, or lost ownership before admission', async t => {
  for (const mode of ['wrong-id','ambiguous','moved','unattached','remote']) {
    const f = coordination(t, mode);
    if (mode === 'wrong-id') f.project.workspaceId = 'other';
    if (mode === 'ambiguous') f.v3.tables.workspaces.other = f.v3.tables.workspaces.w;
    const result = await f.run();
    assert.equal(result.status,'blocked',mode);
    const {created,sent,guessed} = f.report();
    assert.equal(Boolean(created), !['wrong-id','ambiguous'].includes(mode), mode);
    assert.equal(sent,0,mode);
    assert.equal(guessed,0,mode);
  }
});
