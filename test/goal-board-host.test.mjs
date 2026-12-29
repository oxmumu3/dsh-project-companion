import test from 'node:test';
import assert from 'node:assert/strict';
const mod=await import('../src/goal-board-host.js').catch(()=>({}));
function fixture(){
 let current=true,header={id:'s1',cwd:'/synthetic/root',isSeeded:false},bytes=2000,cwd='/synthetic/root',created=0;
 const snapshot={revision:'scope',grants:[{workspaceId:'w',root:'/synthetic/root',sessionIds:['s1']}]};
 const calls=[];const controller={list:async()=>({items:[{sessionId:'s1',cwd}]}),projections:async()=>({kind:'sequenced',asOfSeq:4,values:{workingDirectory:cwd}}),page:async()=>{calls.push('page');return{records:[{type:'event',event:{seq:1,time:1793400000000,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'目标'}]}}},{type:'event',event:{seq:2,type:'user/message',data:{source:{kind:'system'},content:[{type:'text',text:'PRIVATE_INJECTED'}]}}},{type:'event',event:{seq:3,time:1793400001000,type:'assistant/message',data:{message:{content:[{type:'text',text:'进展'},{type:'tool_use',text:'PRIVATE_TOOL'}]}}}}],hasMore:true};},create:async arg=>{created++;header={id:arg.sessionId,isSeeded:false};return{sessionId:arg.sessionId};}};
 const persistence={stat:async()=>({header,sizeBytes:bytes,formatStatus:'current'})};const access={assertCurrent:async()=>{if(!current)throw Error('revoked');}};
 const ctx={get:name=>name==='sessionController'?controller:name==='sessionPersistence'?persistence:null};
 assert.equal(typeof mod.createGoalBoardHost,'function','native host adapter missing');const host=mod.createGoalBoardHost({ctx,access});
 return{host,snapshot,calls,controller,get created(){return created;},setHeader:h=>header=h,setBytes:n=>bytes=n,setCwd:p=>cwd=p,revoke:()=>current=false};
}
test('cold native history keeps only direct user/assistant text within chosen root',async()=>{const f=fixture();const value=await f.host.readSession(f.snapshot.grants[0],'s1',{snapshot:f.snapshot});assert.equal(value.records.length,2);assert.equal(value.hasMore,true);assert.ok(!JSON.stringify(value).includes('PRIVATE'));assert.deepEqual(f.calls,['page']);assert.equal(f.created,0);});
test('oversized or forked sessions fail before reading content',async()=>{for(const mutate of [f=>f.setBytes(5e6),f=>f.setHeader({id:'s1',cwd:'/synthetic/root',isSeeded:true}),f=>f.setHeader({id:'s1',cwd:'/other',isSeeded:false}),f=>f.setHeader({id:'s1',cwd:'/synthetic/root',parentSession:'parent',isSeeded:false}),f=>f.setBytes(undefined)]){const f=fixture();mutate(f);await assert.rejects(f.host.readSession(f.snapshot.grants[0],'s1',{snapshot:f.snapshot}));assert.equal(f.calls.length,0);}});
test('working-directory changes and revocation during page discard result',async()=>{for(const kind of ['cwd','grant']){const f=fixture(),page=f.controller.page;f.controller.page=async(...a)=>{const r=await page(...a);kind==='cwd'?f.setCwd('/other'):f.revoke();return r;};await assert.rejects(f.host.readSession(f.snapshot.grants[0],'s1',{snapshot:f.snapshot}));}});
test('dedicated conversation is native-created once per request and never submitted',async()=>{const f=fixture(),result=await f.host.create({projectId:'goal1'});assert.match(result.sessionId,/^dot-goal-/);assert.equal(f.created,1);assert.equal(await f.host.verify(result.sessionId,{projectId:'goal1',linked:false}),true);assert.equal(await f.host.verify('family_owner_1',{linked:true}),false);assert.equal(await f.host.verify(result.sessionId,{projectId:'other',linked:false}),false);assert.deepEqual(f.calls,[]);});
test('restart trusts only persisted goal linkage plus ordinary dedicated header',async()=>{const f=fixture();f.setHeader({id:'dot-goal-old',isSeeded:false});assert.equal(await f.host.verify('dot-goal-old',{projectId:'goal1',linked:true}),true);assert.equal(await f.host.verify('dot-goal-old',{projectId:'goal1',linked:false}),false);f.setHeader({id:'dot-goal-old',isSeeded:false,origin:'subagent'});assert.equal(await f.host.verify('dot-goal-old',{linked:true}),false);});

test('a remote execution host is not a local grant even at the identical cwd',async()=>{
 const f=fixture(),project=f.controller.projections;
 f.controller.projections=async()=>{const result=await project();result.values.workingDirectoryHost={id:'remote',cwd:result.values.workingDirectory};return result;};
 await assert.rejects(f.host.readSession(f.snapshot.grants[0],'s1',{snapshot:f.snapshot}));
 assert.deepEqual(f.calls,[]);
});
