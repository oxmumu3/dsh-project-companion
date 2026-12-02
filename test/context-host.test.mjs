import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import CommandRuntime from '@deepseek-ai/dsh-commands';
import Storage from '@deepseek-ai/dsh-storage';
import * as JsonStorage from '@deepseek-ai/dsh-storage-json';
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain';
import SessionStore,{SessionId} from '@deepseek-ai/dsh-session';

async function fixture(t,options={}){
  const {installCompanion}=await import('../index.js');
  const root=await realpath(await mkdtemp(join(tmpdir(),'dot-context-host-')));
  const ctx=new Context();
  for(const [plugin,config] of [[SystemPrompt,{}],[ToolRuntime,{mode:'native'}],[CommandRuntime,undefined],[Storage,undefined],[JsonStorage,{root:join(root,'storage')}],[StorageDomain,{backend:'json'}],[SessionStore,undefined]])await ctx.plugin(plugin,config);
  const agents=new Map(),routes=new Map(),calls=[],closed=[];
  ctx.provide('agents',{get:id=>agents.get(id),list:()=>[...agents.values()]});
  ctx.provide('workingDirectory',{get:session=>session.header.cwd});
  ctx.provide('workspaceRegistry',{list:()=>[]});
  ctx.provide('connection',{fetch:{register:route=>{routes.set(route.path,route);return()=>routes.delete(route.path);}}});
  let connection={state:'bound',sessionId:'context-owner',bindingKey:'a'.repeat(64)};
  const session=ctx.sessions.create(SessionId('context-owner'),{meta:{cwd:root}});
  const agent={id:session.id,session,ctx,status:'idle'};agents.set(agent.id,agent);
  let adapter;
  const config={didaToken:'synthetic-private-token',flomoToken:'',googleClientId:'',googleClientSecret:'',googleRefreshToken:''};
  const googleTokenVault=options.vaultFactory?.(config);
  const transport={catalog:async(source,{signal})=>{calls.push({type:'catalog',source});return options.catalog?.(source,{signal})??{tools:[{name:'list_projects',inputSchema:{type:'object',properties:{limit:{type:'integer'},offset:{type:'integer'}}}}],fetchedAt:'2026-10-19T12:00:00Z'};},call:async(source,name,args,{signal})=>{calls.push({type:'call',source,name,args});return options.call?.(source,name,args,{signal})??{value:{structuredContent:{projects:[{id:'p1',name:'当前事项'}]}},fetchedAt:'2026-10-19T12:00:00Z'};},close:async()=>closed.push('transport')};
  const googleAuth={status:()=>({clientConfigured:false,refreshConfigured:false,authInProgress:false}),start:async()=>{calls.push({type:'google_authorize'});return{url:'https://accounts.google.com/o/oauth2/v2/auth?state=synthetic',expiresAt:'2026-10-19T12:05:00Z'};},getToken:async()=>{throw new Error('must not access Google');},close:async()=>closed.push('googleAuth')};
  options.onRoot?.(ctx);
  const plugin=await ctx.plugin({name:'synthetic-context-host',inject:['tools','commands','storageDomain','sessions','systemPrompt'],async apply(scope){adapter=await installCompanion(scope,{clock:()=>new Date('2026-10-19T12:00:00Z'),...(options.useRealSetup?{}:{readSetup:async()=>connection}),...(options.fetch?{fetch:options.fetch}:{}),readNativeRoute:options.readNativeRoute??(async()=>({kind:'unbound'})),readBinding:async()=>null,context:{readConfig:()=>({...config}),...(googleTokenVault?{googleTokenVault}:{}),googlePublisher:options.googlePublisher??null,fetch:options.contextFetch??(async()=>{throw new Error('Synthetic context host must not contact real services');}),transport,googleAuth,...(options.flomoAuth?{flomoAuth:options.flomoAuth}:{}),...(options.didaAuth?{didaAuth:options.didaAuth}:{}),...(options.googleCalendarAuth?{googleCalendarAuth:options.googleCalendarAuth}:{}),...(options.googleSuiteAuth?{googleSuiteAuth:options.googleSuiteAuth}:{}),...(options.googleMcpAccounts?{googleMcpAccounts:options.googleMcpAccounts}:{}),...(options.suiteTransport?{suiteTransport:options.suiteTransport}:{}),...(options.calendarTransport?{calendarTransport:options.calendarTransport}:{})},timers:{setInterval(){throw new Error('context must not start timers');},clearInterval(){}}});}});
  let number=0;
  const tool=async args=>{const response=await ctx.tools.execute({callId:'context-test-'+(++number),name:'personal_context',arguments:args,agent,signal:new AbortController().signal});assert.equal(response.isError,false,JSON.stringify(response));return response.value;};
  const project=async args=>{const response=await ctx.tools.execute({callId:'context-project-'+(++number),name:'project_companion',arguments:args,agent,signal:new AbortController().signal});assert.equal(response.isError,false,JSON.stringify(response));return response.value;};
  const route=()=>routes.get('/api/project_companion/context');
  const get=async()=>{const response=await route().fetch(new Request('http://localhost/api/project_companion/context'));return{status:response.status,value:await response.json()};};
  const post=async body=>{const response=await route().fetch(new Request('http://localhost/api/project_companion/context',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));return{status:response.status,value:await response.json()};};
  const close=()=>ctx.fiber.dispose();
  t.after(async()=>{await close();await rm(root,{recursive:true,force:true});});
  return{ctx,agent,agents,routes,calls,closed,adapter,plugin,config,googleTokenVault,tool,project,get,post,route,close,setConnection:value=>connection=value};
}

test('installs a passive native context tool and authenticated route without reading sources',async t=>{
  const h=await fixture(t);
  assert.ok((typeof h.ctx.tools.schemas==='function'?h.ctx.tools.schemas(h.agent):h.ctx.tools.getAll(h.agent)).some(tool=>tool.name==='personal_context'));
  assert.ok(h.route());
  const snapshot=await h.get();
  assert.equal(snapshot.status,200);assert.equal(snapshot.value.sources.length,8);assert.equal(snapshot.value.googleAuth.refreshConfigured,false);
  assert.equal(snapshot.value.sources.find(row=>row.id==='dida').configured,true);
  assert.equal(h.calls.length,0);
  assert.equal(JSON.stringify(snapshot).includes('synthetic-private-token'),false);
  assert.ok(h.adapter.context);
});

test('installed OAuth Dida uses bounded official REST while legacy token keeps its explicit MCP route',async t=>{
 const requests=[];const h=await fixture(t,{contextFetch:async(url,init)=>{requests.push({url,init});return new URL(url).pathname==='/open/v1/project'?Response.json([{id:'p1',name:'Example list'}]):Response.json({project:{id:'p1'},tasks:[{id:'t1',projectId:'p1',title:'test task',status:0}]});}});
 h.config.didaOAuthCredentials=JSON.stringify({version:1,source:'dida',connectionId:'connection',clientId:'client',accessToken:'synthetic-oauth',refreshToken:'',expiresAt:Date.parse('2026-10-20T12:00:00Z'),scope:'tasks:read'});
 const c=await h.tool({action:'connect',source:'dida',userRequested:true});assert.match(c.text,/已连接/);assert.deepEqual(requests,[]);assert.deepEqual(h.calls,[]);
 const result=await h.tool({action:'query',source:'dida',operation:'projects',limit:2,userRequested:true});assert.equal(result.items[0].title,'Example list');assert.equal(requests.length,1);assert.equal(requests[0].url,'https://api.dida365.com/open/v1/project?offset=0&limit=2');assert.equal(requests[0].init.headers.authorization,'Bearer synthetic-oauth');assert.deepEqual(h.calls,[]);
 const searched=await h.tool({action:'query',source:'dida',operation:'search',query:'test',userRequested:true});assert.equal(searched.items.length,1);assert.equal(requests.length,3);assert.deepEqual(h.calls,[]);
 h.config.didaOAuthCredentials='';await h.tool({action:'connect',source:'dida',userRequested:true});await h.tool({action:'query',source:'dida',operation:'projects',userRequested:true});assert.equal(h.calls.at(-1).name,'list_projects');assert.equal(requests.length,3);
 h.config.didaOAuthCredentials='invalid';const before=h.calls.length;const invalid=await h.tool({action:'connect',source:'dida',userRequested:true});assert.equal(invalid.status,'blocked');assert.equal(h.calls.length,before,'invalid OAuth cannot fall back to saved legacy token');
});

test('context tool requires explicit user intent and reads only an enabled exact source',async t=>{
  const h=await fixture(t);
  assert.equal((await h.tool({action:'query',source:'dida',operation:'projects'})).status,'blocked');
  assert.equal(h.calls.length,0);
  const connected=await h.tool({action:'connect',source:'dida',userRequested:true});
  assert.equal(connected.sources.find(row=>row.id==='dida').enabled,true);
  await h.tool({action:'query',source:'dida',operation:'projects',userRequested:true});
  assert.deepEqual(h.calls.map(row=>row.type),['catalog','catalog','call']);
  assert.equal(h.calls.at(-1).name,'list_projects');
  const before=h.calls.length;
  assert.equal((await h.tool({action:'query',source:'flomo',operation:'search',query:'AI',userRequested:true})).status,'blocked');
  assert.equal(h.calls.length,before);
});

test('authenticated context route rejects extra fields, secret text, wrong media type and oversized requests',async t=>{
  const h=await fixture(t);
  for(const input of [{action:'connect',source:'dida',token:'do-not-store'},{action:'google_authorize',source:'gmail'},{action:'query',source:'dida'},{action:'connect',source:'unknown'}])assert.equal((await h.post(input)).status,400);
  const bad=await h.route().fetch(new Request('http://localhost/api/project_companion/context',{method:'POST',body:'{}'}));assert.equal(bad.status,415);
  const huge=await h.route().fetch(new Request('http://localhost/api/project_companion/context',{method:'POST',headers:{'content-type':'application/json'},body:' '.repeat(5000)}));assert.equal(huge.status,413);
  assert.equal(h.calls.length,0);
});

test('native route resumes only its original bound session on an explicit POST, never on GET',async t=>{
  const h=await fixture(t);h.agents.delete(h.agent.id);
  const resumed=[];h.ctx.provide('sessionController',{resolveAgent:async id=>{resumed.push(id);h.agents.set(h.agent.id,h.agent);return{agent:h.agent};}});
  assert.equal((await h.get()).status,200);assert.deepEqual(resumed,[]);
  assert.equal((await h.post({action:'connect',source:'dida'})).status,200);
  assert.deepEqual(resumed,[h.agent.id]);assert.deepEqual(h.calls.map(row=>row.type),['catalog']);
});

test('changed binding during native owner resume prevents source discovery and authorization',async t=>{
  const h=await fixture(t);h.agents.delete(h.agent.id);
  h.ctx.provide('sessionController',{resolveAgent:async()=>{h.agents.set(h.agent.id,h.agent);h.setConnection({state:'bound',sessionId:'different-owner',bindingKey:'b'.repeat(64)});return{agent:h.agent};}});
  assert.equal((await h.post({action:'connect',source:'dida'})).status,400);assert.equal(h.calls.length,0);
});

test('only native explicit google_authorize returns a browser link',async t=>{
  const h=await fixture(t);
  const result=await h.post({action:'google_authorize'});
  assert.equal(result.status,200);assert.match(result.value.url,/^https:\/\/accounts\.google\.com\//);
  assert.deepEqual(h.calls.map(row=>row.type),['google_authorize']);
});

test('global pause stops new context reads and existing connections survive resume',async t=>{
  const h=await fixture(t);await h.tool({action:'connect',source:'dida',userRequested:true});
  await h.project({action:'pause'});
  assert.equal((await h.tool({action:'query',source:'dida',operation:'projects',userRequested:true})).status,'blocked');
  assert.equal(h.calls.length,1);
  await h.project({action:'resume'});
  assert.notEqual((await h.tool({action:'query',source:'dida',operation:'projects',userRequested:true})).status,'blocked');
});

test('unknown binding fails closed while a positively unbound native session can connect',async t=>{
  const h=await fixture(t);h.setConnection({state:'unknown'});
  // The fixture readNativeRoute positively verifies this is a native, unbound session.
  assert.equal((await h.tool({action:'connect',source:'dida',userRequested:true})).sources.find(row=>row.id==='dida').enabled,true);
  const unknown=await fixture(t,{readNativeRoute:async()=>({kind:'unknown'})});unknown.setConnection({state:'unknown'});
  assert.equal((await unknown.tool({action:'connect',source:'dida',userRequested:true})).status,'blocked');
  assert.equal(unknown.calls.length,0);
});

test('plugin disposal aborts context work and closes only its own native route and services',async t=>{
  let entered;
  const ready=new Promise(resolve=>entered=resolve);
  let wait=false;
  const h=await fixture(t,{catalog:async(source,{signal})=>{if(!wait)return{tools:[{name:'list_projects',inputSchema:{type:'object'}}]};entered();return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('private source failure')),{once:true}));}});
  await h.tool({action:'connect',source:'dida',userRequested:true});wait=true;
  const pending=h.tool({action:'query',source:'dida',operation:'projects',userRequested:true});await ready;
  await h.close();assert.equal((await pending).status,'blocked');
  assert.ok(h.closed.includes('transport'));assert.ok(h.closed.includes('googleAuth'));
  assert.equal(h.routes.has('/api/project_companion/context'),false);
});

test('context cleanup rejection is observed immediately while unrelated project cleanup drains',async t=>{
  const h=await fixture(t);
  const original=h.adapter.context.close;
  h.adapter.context.close=()=>{void original();return Promise.reject(new Error('synthetic failed context store cleanup'));};
  const closeMemory=h.adapter.memory.close;
  h.adapter.memory.close=async()=>{await new Promise(resolve=>setImmediate(resolve));return closeMemory();};
  await h.close();
  assert.ok(h.closed.includes('transport'));assert.ok(h.closed.includes('googleAuth'));
});


test('native account authorizations return sanitized first-party links only on explicit owner POST',async t=>{
 const starts=[];const make=source=>({status:()=>({clientConfigured:true,refreshConfigured:false,authInProgress:false}),start:async()=>{starts.push(source);return{url:source==='flomo'?'https://flomoapp.com/integration/grant?state=fixture':'https://dida365.com/oauth/authorize?state=fixture',expiresAt:'2026-10-19T12:05:00Z'};},getToken:async()=>{throw new Error('no private read');},close:async()=>{}});
 const h=await fixture(t,{flomoAuth:make('flomo'),didaAuth:make('dida')});const before=await h.get();assert.equal(before.value.flomoAuth.refreshConfigured,false);assert.equal(before.value.didaAuth.clientConfigured,true);assert.deepEqual(starts,[]);
 for(const source of ['flomo','dida']){const result=await h.post({action:source+'_authorize'});assert.equal(result.status,200);assert.ok(result.value.url.startsWith('https://'));assert.equal((await h.post({action:source+'_authorize',token:'untrusted'})).status,400);}
 assert.deepEqual(starts,['flomo','dida']);assert.equal(h.calls.length,0);
});

test('ordinary Calendar preparation is passive and cannot use the legacy Google authorization',async t=>{
 const h=await fixture(t,{googlePublisher:null});const snapshot=await h.get();assert.equal(snapshot.value.googleCalendarAuth.clientConfigured,false);assert.equal(snapshot.value.sources.find(row=>row.id==='calendar').configured,false);assert.equal((await h.post({action:'google_calendar_authorize'})).status,400);assert.equal(h.calls.length,0);
});
test('Calendar native authorization is owner gated and separate from advanced MCP; only explicit query reaches REST',async t=>{
 let guard,connected=true;const events=[];const auth={status:()=>({clientConfigured:true,refreshConfigured:connected,authInProgress:false}),credentialState:()=>({configured:connected,key:'c'.repeat(64)}),start:async o=>{guard=o.authorizeMutation;assert.equal(await guard(),true);events.push('authorize');return{url:'https://accounts.google.com/o/oauth2/v2/auth?state=calendar',expiresAt:'2026-10-19T12:05:00Z'};},getToken:async()=>{throw Error('injected REST handles token');},close:async()=>events.push('auth close')};
 const calendar={catalog:async()=>{events.push('catalog');return{provenance:'bundled-contract',tools:[{name:'list_events',inputSchema:{type:'object'}}]};},call:async()=>{events.push('read');return{value:{items:[]},coverage:{source:'calendar',calendarId:'primary',from:'2026-10-19T12:00:00Z',to:'2026-10-20T12:00:00Z',returned:0,hasMore:false}};},close:async()=>events.push('rest close')};
 const h=await fixture(t,{googleCalendarAuth:auth,calendarTransport:calendar});assert.deepEqual(events,[]);assert.equal((await h.post({action:'google_calendar_authorize'})).status,200);assert.deepEqual(events,['authorize']);assert.equal((await h.post({action:'google_calendar_authorize',source:'calendar'})).status,400);const c=await h.tool({action:'connect',source:'calendar',userRequested:true});assert.match(c.text,/已连接/);assert.equal(events.includes('read'),false);const r=await h.tool({action:'query',source:'calendar',operation:'upcoming',userRequested:true});assert.match(r.text,/Google 日历 · 读取于/);assert.deepEqual(h.calls,[]);h.setConnection({state:'bound',sessionId:'other',bindingKey:'b'.repeat(64)});await assert.rejects(guard());assert.equal((await h.tool({action:'query',source:'calendar',operation:'upcoming',userRequested:true})).status,'blocked');await h.close();assert.ok(events.includes('auth close'));assert.ok(events.includes('rest close'));
});

test('registered Calendar publisher stays passive until explicit owner login and cannot read without user authorization',async t=>{
  const requests=[];
  const publisher={kind:'desktop',clientId:'synthetic-registration.apps.googleusercontent.com',clientSecret:'synthetic-public-desktop'};
  const h=await fixture(t,{googlePublisher:publisher,contextFetch:async(url,init)=>{requests.push({url,method:init?.method});throw new Error('Synthetic host must not contact Google');}});
  assert.equal(requests.length,0,'install must not fetch metadata, tokens or private Calendar data');
  assert.equal(h.adapter.googleCalendarAuth.status().clientConfigured,true,'publisher metadata reaches the real controller');
  const first=await h.get();
  assert.equal(first.status,200);
  assert.deepEqual(first.value.googleCalendarAuth,{clientConfigured:true,refreshConfigured:false,authInProgress:false});
  const row=first.value.sources.find(source=>source.id==='calendar');
  assert.equal(row.configured,false,'registered app is not a user account connection');
  assert.equal(row.enabled,false);
  assert.equal(requests.length,0,'GET is a local status projection');
  assert.deepEqual(h.calls,[]);
  assert.doesNotMatch(JSON.stringify(first.value),/synthetic-registration|synthetic-public-desktop/);
  assert.equal((await h.post({action:'connect',source:'calendar'})).status,400);
  assert.equal((await h.tool({action:'query',source:'calendar',operation:'upcoming',userRequested:true})).status,'blocked');
  assert.equal(requests.length,0,'missing user authorization cannot fetch or refresh tokens');
  const started=await h.post({action:'google_calendar_authorize'});
  assert.equal(started.status,200);
  const url=new URL(started.value.url),redirect=new URL(url.searchParams.get('redirect_uri'));
  assert.equal(url.origin+url.pathname,'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('client_id'),publisher.clientId);
  assert.deepEqual(url.searchParams.get('scope').split(' '),['https://www.googleapis.com/auth/calendar.events.readonly']);
  assert.equal(url.searchParams.get('include_granted_scopes'),null);
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  assert.equal(redirect.hostname,'127.0.0.1');
  assert.equal(redirect.pathname,'/oauth2/callback');
  assert.ok(Number(redirect.port)>0);
  assert.doesNotMatch(JSON.stringify(started.value),/synthetic-public-desktop|access_token|refresh_token/);
  assert.equal(h.adapter.googleCalendarAuth.status().authInProgress,true);
  const waiting=await h.get();
  assert.equal(waiting.value.googleCalendarAuth.refreshConfigured,false);
  assert.equal(waiting.value.sources.find(source=>source.id==='calendar').configured,false);
  assert.equal((await h.post({action:'connect',source:'calendar'})).status,400);
  assert.equal((await h.tool({action:'query',source:'calendar',operation:'upcoming',userRequested:true})).status,'blocked');
  assert.deepEqual(requests,[],'generating a link is not a token exchange or Calendar read');
  assert.deepEqual(h.calls,[],'ordinary Calendar never calls the legacy Google/MCP stub');
  await h.close();
  assert.equal(h.adapter.googleCalendarAuth.status().authInProgress,false);
  await assert.rejects(h.adapter.googleCalendarAuth.start({authorizeMutation:async()=>true}),/已关闭/);
  await assert.rejects(fetch(redirect),/fetch failed/);
  assert.deepEqual(requests,[]);
});


test('Google suite native login exposes only sanitized actual grants and requires owner and explicit POST',async t=>{
 const events=[];let guard;const suite={status:()=>({clientConfigured:true,refreshConfigured:true,authInProgress:false,grantedSources:['gmail','drive','untrusted'],refreshToken:'must-not-expose'}),credentialState:source=>({configured:['gmail','drive','docs','sheets','slides'].includes(source),key:'d'.repeat(64)}),start:async options=>{guard=options.authorizeMutation;assert.equal(await guard(),true);events.push('authorize');return{url:'https://accounts.google.com/o/oauth2/v2/auth?state=fixture',expiresAt:'2026-10-19T12:05:00Z'};},getToken:async()=>{throw Error('no live fetch');},close:async()=>events.push('auth close')};
 const transport={catalog:async()=>{events.push('catalog');return{provenance:'bundled-contract',tools:[{name:'search_threads',inputSchema:{type:'object'}}]};},call:async()=>{events.push('read');return{value:{messages:[]}};},close:async()=>events.push('transport close')};
 const h=await fixture(t,{googleSuiteAuth:suite,suiteTransport:transport,contextFetch:async(url,init)=>{assert.equal(url,'https://oauth2.googleapis.com/token');assert.equal(init.method,'GET');assert.equal(init.credentials,'omit');assert.equal(init.body,undefined);events.push('public probe');return new Response('',{status:404});}});const before=await h.get();assert.deepEqual(before.value.googleSuiteAuth,{clientConfigured:true,refreshConfigured:true,authInProgress:false,grantedSources:['gmail','drive']});assert.equal(before.value.sources.find(r=>r.id==='gmail').configured,true);assert.equal(before.value.sources.find(r=>r.id==='calendar').configured,false);assert.deepEqual(events,[]);assert.doesNotMatch(JSON.stringify(before.value),/must-not-expose/);
 assert.equal((await h.post({action:'google_suite_authorize'})).status,200);assert.equal((await h.post({action:'google_suite_authorize',token:'not-accepted'})).status,400);assert.equal((await h.post({action:'connect',source:'gmail'})).status,200);assert.deepEqual(events,['public probe','authorize','catalog']);assert.equal((await h.tool({action:'query',source:'gmail',operation:'search',query:'test',userRequested:true})).source,'gmail');assert.deepEqual(events,['public probe','authorize','catalog','catalog','read']);assert.deepEqual(h.calls,[]);
 h.setConnection({state:'bound',sessionId:'another-owner',bindingKey:'b'.repeat(64)});await assert.rejects(guard());assert.equal((await h.tool({action:'query',source:'gmail',operation:'search',query:'test',userRequested:true})).status,'blocked');await h.close();assert.ok(events.includes('auth close'));assert.ok(events.includes('transport close'));
});

test('suite registration is passive and full-login request has only the three read scopes',async t=>{
 const requests=[];const h=await fixture(t,{googlePublisher:{kind:'desktop',clientId:'suite-fixture.apps.googleusercontent.com'},contextFetch:async(url,init)=>{assert.equal(url,'https://oauth2.googleapis.com/token');assert.equal(init.method,'GET');assert.equal(init.body,undefined);assert.equal(init.credentials,'omit');requests.push('public probe');return new Response('',{status:404});}});const state=await h.get();assert.deepEqual(requests,[]);assert.deepEqual(state.value.googleSuiteAuth,{clientConfigured:true,refreshConfigured:false,authInProgress:false,grantedSources:[]});const started=await h.post({action:'google_suite_authorize'});assert.equal(started.status,200);const url=new URL(started.value.url);assert.deepEqual(url.searchParams.get('scope').split(' '),['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/calendar.events.readonly','https://www.googleapis.com/auth/drive.readonly']);assert.equal(url.searchParams.get('include_granted_scopes'),null);assert.equal(url.searchParams.get('code_challenge_method'),'S256');assert.deepEqual(requests,['public probe']);await h.project({action:'pause'});assert.equal((await h.post({action:'google_suite_authorize'})).status,400);
});


test('installed Google query secures an old Suite grant before token HTTP and keeps the source lease',async t=>{
 const {createGoogleTokenVault}=await import('../src/google-token-vault.js');const requests=[],keys=new Map();let rawConfig;
 const publisher={kind:'desktop',clientId:'suite-fixture.apps.googleusercontent.com',clientSecret:'synthetic-desktop-registration'};
 const scopes=['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/calendar.events.readonly','https://www.googleapis.com/auth/drive.readonly'];
 const h=await fixture(t,{googlePublisher:publisher,vaultFactory:config=>{rawConfig=config;return createGoogleTokenVault({scope:'native-fixture-profile',rawReadConfig:()=>({...config}),rawWrite:async(source,value,conditions)=>{assert.equal(await conditions.authorizeMutation(),true);assert.equal(config[source+'OAuthCredentials']??'',conditions.expectedValue??'');config[source+'OAuthCredentials']=value;},keychain:{supported:true,write:async(k,v)=>keys.set(k,v),read:async k=>keys.get(k),remove:async k=>keys.delete(k)}});},contextFetch:async(url,init)=>{
  assert.doesNotMatch(rawConfig.googleSuiteOAuthCredentials,/synthetic-private-refresh/,'no Google request can precede encrypted persistence');requests.push(url);
  if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'synthetic-access',token_type:'Bearer',expires_in:3600,scope:scopes.join(' ')});
  if(url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages'))return Response.json({messages:[]});throw Error('unexpected request');
 }});
 h.config.googleSuiteOAuthCredentials=JSON.stringify({version:1,source:'google-suite',profile:'readonly',connectionId:'saved-fixture',clientId:publisher.clientId,requestedScopes:scopes,grantedScopes:scopes,refreshToken:'synthetic-private-refresh',authorizedAt:'2026-10-19T00:00:00Z'});
 await h.tool({action:'connect',source:'gmail',userRequested:true});assert.equal(requests.length,0);
 const response=await h.tool({action:'query',source:'gmail',operation:'search',query:'fixture',userRequested:true});
 assert.equal(response.source,'gmail');assert.equal(requests.length,2);assert.equal(keys.size,1);assert.doesNotMatch(h.config.googleSuiteOAuthCredentials,/synthetic-private-refresh/);
});

test('missing independent Calendar key cannot silently connect a different Suite calendar grant',async t=>{
 const {createGoogleTokenVault}=await import('../src/google-token-vault.js');
 const publisher={kind:'desktop',clientId:'suite-fixture.apps.googleusercontent.com',clientSecret:'synthetic-desktop-registration'};
 const scopes=['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/calendar.events.readonly','https://www.googleapis.com/auth/drive.readonly'];
 const keys=new Map(),calls=[];let seedRaw={googleSuiteOAuthCredentials:'',googleCalendarOAuthCredentials:''};
 const keychain={supported:true,async write(k,v){keys.set(k,v);},async read(k){return keys.get(k)??null;},async remove(k){keys.delete(k);}};
 const seed=createGoogleTokenVault({scope:'independent-calendar-account-isolation',rawReadConfig:()=>({...seedRaw}),rawWrite:async(source,value,conditions)=>{assert.equal(await conditions.authorizeMutation(),true);assert.equal(seedRaw[source+'OAuthCredentials'],conditions.expectedValue);seedRaw[source+'OAuthCredentials']=value;},keychain});
 for(const source of ['googleSuite','googleCalendar']){
  const calendar=source==='googleCalendar';const grant=JSON.stringify({version:1,source:calendar?'calendar':'google-suite',profile:calendar?'primary-events':'readonly',connectionId:calendar?'calendar-account-A':'suite-account-B',clientId:publisher.clientId,requestedScopes:calendar?[scopes[1]]:scopes,grantedScopes:calendar?[scopes[1]]:scopes,refreshToken:calendar?'synthetic-calendar-A-refresh':'synthetic-suite-B-refresh',authorizedAt:'2026-10-19T00:00:00Z'});
  await seed.saveCredentials(source,grant,{expectedValue:'',authorizeMutation:async()=>true});
 }
 const calendarAccount=JSON.parse(seedRaw.googleCalendarOAuthCredentials).account;keys.delete(calendarAccount);await seed.close();
 const h=await fixture(t,{googlePublisher:publisher,vaultFactory:config=>{Object.assign(config,seedRaw);return createGoogleTokenVault({scope:'independent-calendar-account-isolation',rawReadConfig:()=>({...config}),rawWrite:async(source,value,conditions)=>{assert.equal(await conditions.authorizeMutation(),true);config[source+'OAuthCredentials']=value;},keychain});},contextFetch:async(url,init)=>{calls.push({url,grant:new URLSearchParams(init?.body??'').get('refresh_token')});if(url==='https://oauth2.googleapis.com/token')return Response.json({access_token:'synthetic-suite-B-access',expires_in:3600,token_type:'Bearer',scope:scopes.join(' ')});return Response.json({items:[]});}});
 const status=await h.get(),calendar=status.value.sources.find(row=>row.id==='calendar');
 assert.equal(calendar.configured,false,'persisted independent Calendar must remain selected and fail closed instead of silently using Suite account B');
 assert.equal(status.value.googleSuiteAuth.refreshConfigured,true,'unrelated Suite grant remains available');
 const connected=await h.tool({action:'connect',source:'calendar',userRequested:true});assert.equal(connected.status,'blocked');assert.equal(calls.length,0);
});

test('dispose during startup vault hydration aborts before installing routes or requesting data',{timeout:4000},async t=>{
 let root,entered;const ready=new Promise(resolve=>entered=resolve);const events=[];
 const installing=fixture(t,{onRoot:ctx=>{root=ctx;},vaultFactory:config=>({
  readConfig:()=>({...config}),status:()=>({supported:true}),
  async prepare({source,signal}){events.push('prepare:'+source);entered();await new Promise((resolve,reject)=>{if(signal.aborted)reject(Error('aborted'));else signal.addEventListener('abort',()=>{events.push('aborted');reject(Error('aborted'));},{once:true});});},
  async saveCredentials(){throw Error('must not write during startup');},async migrateLegacy(){throw Error('must not migrate during startup');},
  async close(){events.push('vault:close');},
 })});
 await ready;const closing=root.fiber.dispose();await closing;const h=await installing;
 assert.equal(events.filter(x=>x==='vault:close').length,1);assert.ok(events.includes('aborted'));
 assert.deepEqual(events.filter(x=>x.startsWith('prepare:')),['prepare:googleSuite']);assert.equal(h.routes.size,0);assert.equal(h.calls.length,0);
 assert.equal(h.adapter,undefined,'disposed startup must return before runtime actions are installed');
 assert.ok(h.closed.includes('transport'));assert.ok(h.closed.includes('googleAuth'));
});


test('Google startup disposal observer ignores other fibers and is removed with its own plugin',async t=>{
 const h=await fixture(t);const observerCount=()=>h.ctx.events._hooks['internal/plugin'].filter(hook=>hook.ctx.fiber===h.plugin).length;
 assert.equal(observerCount(),1);
 const unrelated=await h.ctx.plugin({name:'unrelated-lifecycle-fixture',apply(){}});await unrelated.dispose();
 assert.equal((await h.get()).status,200,'disposing another plugin must not close Dot');
 assert.notEqual((await h.tool({action:'connect',source:'dida',userRequested:true})).status,'blocked');
 await h.plugin.dispose();assert.equal(observerCount(),0);assert.equal(h.routes.has('/api/project_companion/context'),false);
});


test('Google callback attempt status is sanitized independently of an existing saved authorization',async t=>{
 const suite={status:()=>({clientConfigured:true,refreshConfigured:true,authInProgress:false,grantedSources:['gmail'],lastAttempt:{status:'failed',reason:'code_rejected',secret:'PRIVATE',url:'https://PRIVATE',code:'PRIVATE'}}),credentialState:()=>({configured:false,key:'d'.repeat(64)})};
 const h=await fixture(t,{googleSuiteAuth:suite});const r=await h.get();assert.deepEqual(r.value.googleSuiteAuth.lastAttempt,{status:'failed',reason:'code_rejected'});assert.equal(r.value.googleSuiteAuth.refreshConfigured,true);assert.doesNotMatch(JSON.stringify(r.value),/PRIVATE|secret|https:\/\/PRIVATE/);
});

test('standalone Desktop without WeChat binding allows Google Suite OAuth and connect/disconnect while unknown still fails closed',async t=>{
 for(const standaloneState of ['waiting-qr','missing','auth-unavailable']){
  const calls=[];
  const suite={status:()=>({clientConfigured:true,refreshConfigured:false,authInProgress:false,grantedSources:[]}),credentialState:()=>({configured:false,key:'d'.repeat(64)}),start:async settings=>{assert.equal(await settings.authorizeMutation(),true);calls.push('suite_start');return{url:'https://accounts.google.com/o/oauth2/v2/auth?state=standalone',expiresAt:'2099-01-01T00:00:00Z'};}};
  const h=await fixture(t,{googleSuiteAuth:suite,contextFetch:async()=>new Response('',{status:404})});
  h.setConnection({state:standaloneState});
  const snap=await h.get();
  assert.equal(snap.status,200);
  assert.equal(snap.value.bindingRevision,null);
  const authRes=await h.post({action:'google_suite_authorize'});
  assert.equal(authRes.status,200);
  assert.match(authRes.value.url,/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
  assert.deepEqual(calls,['suite_start']);
  const connRes=await h.post({action:'connect',source:'dida'});
  assert.equal(connRes.status,200);
  assert.equal(connRes.value.sources.find(row=>row.id==='dida').enabled,true);
  const discRes=await h.post({action:'disconnect',source:'dida'});
  assert.equal(discRes.status,200);
  assert.equal(discRes.value.sources.find(row=>row.id==='dida').enabled,false);
  assert.equal((await h.post({action:'google_suite_authorize',expectedBindingRevision:'a'.repeat(64)})).status,400);
  h.setConnection({state:'unknown'});
  assert.equal((await h.post({action:'google_suite_authorize'})).status,400);
  assert.equal((await h.post({action:'connect',source:'dida'})).status,400);
 }
});

test('real readWechatSetup on host webServer 401 still allows Google Suite OAuth and connect/disconnect',async t=>{
 const suite={status:()=>({clientConfigured:true,refreshConfigured:false,authInProgress:false,grantedSources:[]}),credentialState:()=>({configured:false,key:'d'.repeat(64)}),start:async settings=>{assert.equal(await settings.authorizeMutation(),true);return{url:'https://accounts.google.com/o/oauth2/v2/auth?state=web401',expiresAt:'2099-01-01T00:00:00Z'};}};
 const h=await fixture(t,{
  useRealSetup:true,
  onRoot:ctx=>ctx.provide('webServer',{getOrigin:()=>'http://127.0.0.1:12345'}),
  fetch:async()=>new Response('unauthorized',{status:401}),
  googleSuiteAuth:suite,
  contextFetch:async()=>new Response('',{status:404}),
 });
 const snap=await h.get();
 assert.equal(snap.status,200);
 assert.equal(snap.value.bindingRevision,null);
 const authRes=await h.post({action:'google_suite_authorize'});
 assert.equal(authRes.status,200);
 assert.match(authRes.value.url,/^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
 const connRes=await h.post({action:'connect',source:'dida'});
 assert.equal(connRes.status,200);
 assert.equal(connRes.value.sources.find(row=>row.id==='dida').enabled,true);
 assert.equal((await h.post({action:'disconnect',source:'dida'})).status,200);
});

test('context route exposes googleWorkspaceMcp multi-account authorize, toggle and disconnect actions',async t=>{
 let mcpState={
  configured:false,
  protocol:'google-workspace-mcp',
  projectId:'winged-metric-516202-i9',
  services:['gmail','calendar','docs','sheets','slides'],
  enabledServices:[],
  accounts:[],
 };
 const fakeMcpAccounts={
  status:()=>structuredClone(mcpState),
  listEnabledAccounts:src=>mcpState.accounts.filter(a=>a.enabledServices.includes(src)),
  hasEnabledService:src=>mcpState.enabledServices.includes(src),
  credentialState:src=>({configured:mcpState.enabledServices.includes(src),key:'e'.repeat(64),accountId:mcpState.accounts[0]?.id??'',email:mcpState.accounts[0]?.email??''}),
  start:async({loginHint}={})=>({
   status:'started',
   protocol:'google-workspace-mcp',
   url:`https://accounts.google.com/o/oauth2/v2/auth?client_id=test-mcp${loginHint?`&login_hint=${encodeURIComponent(loginHint)}`:''}`,
   expiresAt:'2099-01-01T00:00:00Z',
   expiresIn:300,
  }),
  toggleService:async(accountId,service,enabled)=>{
   const acc=mcpState.accounts.find(a=>a.id===accountId);
   assert.ok(acc);
   acc.enabledServices=enabled?[...new Set([...acc.enabledServices,service])]:acc.enabledServices.filter(s=>s!==service);
   mcpState.enabledServices=[...new Set(mcpState.accounts.flatMap(a=>a.enabledServices))];
   return structuredClone(mcpState);
  },
  disconnect:async accountId=>{
   mcpState.accounts=mcpState.accounts.filter(a=>a.id!==accountId);
   mcpState.configured=mcpState.accounts.length>0;
   mcpState.enabledServices=[...new Set(mcpState.accounts.flatMap(a=>a.enabledServices))];
   return structuredClone(mcpState);
  },
  close:async()=>{},
 };
 const h=await fixture(t,{
  useRealSetup:true,
  onRoot:ctx=>ctx.provide('webServer',{getOrigin:()=>'http://127.0.0.1:12345'}),
  fetch:async()=>new Response('unauthorized',{status:401}),
  contextFetch:async()=>new Response('',{status:404}),
 });
 // Verify default snapshot includes googleWorkspaceMcp shape even before any account is added
 const initial=await h.get();
 assert.equal(initial.status,200);
 assert.equal(initial.value.googleWorkspaceMcp.protocol,'google-workspace-mcp');
 assert.deepEqual(initial.value.googleWorkspaceMcp.accounts,[]);

 // Fixture with injected fakeMcpAccounts exercising startup dotSources sync, authorize, toggle_service, and disconnect
 mcpState={
  ...mcpState,
  configured:true,
  enabledServices:['gmail','docs'],
  accounts:[{id:'gws_1',email:'alice@example.com',grantedServices:['gmail','calendar','docs','sheets','slides'],enabledServices:['gmail','docs']}],
 };
 const h2=await fixture(t,{
  useRealSetup:true,
  onRoot:ctx=>ctx.provide('webServer',{getOrigin:()=>'http://127.0.0.1:12345'}),
  fetch:async()=>new Response('unauthorized',{status:401}),
  contextFetch:async()=>new Response('',{status:404}),
  googleMcpAccounts:fakeMcpAccounts,
 });
 const snap2=await h2.get();
 assert.equal(snap2.value.sources.find(s=>s.id==='gmail').state,'connected');
 assert.equal(snap2.value.sources.find(s=>s.id==='docs').state,'connected');
 const authRes=await h2.post({action:'google_mcp_authorize',loginHint:'alice@example.com',addAccount:true});
 assert.equal(authRes.status,200);
 assert.equal(authRes.value.status,'started');
 assert.match(authRes.value.url,/login_hint=alice%40example\.com/);

 const toggleRes=await h2.post({action:'google_mcp_toggle_service',accountId:'gws_1',service:'sheets',enabled:true});
 assert.equal(toggleRes.status,200);
 assert.equal(toggleRes.value.googleWorkspaceMcp.accounts[0].enabledServices.includes('sheets'),true);

 const discRes=await h2.post({action:'google_mcp_disconnect',accountId:'gws_1'});
 assert.equal(discRes.status,200);
 assert.equal(discRes.value.googleWorkspaceMcp.accounts.length,0);
});
