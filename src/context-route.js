import {safeAuthDiagnostic} from './auth-diagnostics.js';
import {safeGoogleAuthAttempt} from './google-auth-attempt.js';
import {safeGoogleReadDiagnostic} from './google-suite-rest.js';
import {createContextSummaryProbe} from './context-summary-probe.js';
import {bindingRevision,matchesBindingRevision} from './workbench-scope.js';
const bound = value => value?.state === 'bound' && typeof value.sessionId === 'string' && value.sessionId.length > 0 && value.sessionId.length <= 200 && /^[a-f0-9]{64}$/.test(value.bindingKey ?? '');
const standaloneStates = new Set(['missing', 'waiting-qr', 'scanned', 'awaiting-message', 'failed', 'auth-unavailable']);
const standalone = value => value?.state === 'unbound';
const same = (left, right) => (bound(left) && bound(right) && left.sessionId === right.sessionId && left.bindingKey === right.bindingKey) || (standalone(left) && standalone(right));
const invalid = () => { throw new Error('Context 操作未完成，请刷新连接状态。'); };
const sourceIds = new Set(['gmail','calendar','drive','docs','sheets','slides','dida','flomo']);
const readStages=new Set(['scope','build','catalog','call','projection']);
const readErrors=new Set(['CONTEXT_AUTH_REQUIRED','CONTEXT_INSUFFICIENT_SCOPE','CONTEXT_TIMEOUT','CONTEXT_HTTP_ERROR','CONTEXT_PROTOCOL_INVALID','CONTEXT_SCHEMA_MISMATCH','CONTEXT_SCOPE_VIOLATION','CONTEXT_BINDING_CHANGED','CONTEXT_NOT_ENABLED','CONTEXT_STOPPED','CONTEXT_INVALID_INPUT','CONTEXT_UNSUPPORTED_OPERATION','CONTEXT_UNAVAILABLE']);
const summaryProbeHints={closed:'简报检查已关闭，请返回 Dot 刷新页面。',paused:'Dot 已暂停，恢复后才能检查简报整理。',binding_unavailable:'原绑定暂不可用，无法继续检查，请先刷新 Dot 的连接状态。',binding_changed:'绑定状态已变化，无法继续检查，请刷新 Dot 后再检查。',owner_unavailable:'原绑定的 Dot 会话尚未载入，请在 Harness 打开原有会话后再检查；未自动启动会话。'};
const rejectSummaryProbe=stage=>{throw Object.assign(new Error('SUMMARY_PROBE_UNAVAILABLE'),{code:'SUMMARY_PROBE_UNAVAILABLE',summaryProbeStage:stage});};

/** Owner-authenticated native settings facade. GET never resumes or queries a source. */
export function createContextRoute({context,googleAuth,googleCalendarAuth,googleSuiteAuth,googleMcpAccounts,flomoAuth,didaAuth,checkGoogleConnection,checkCalendarToken,readConnection,readSummaryConnection=readConnection,resolveOwner,activateOwner,canRun=async()=>true,isClosed=()=>false,authCheckTimeoutMs=30000,readCheckClock=()=>new Date(),summarizeSynthetic,summaryCheckTimeoutMs=60000}={}){
  let closed=false;
  const connectionChecks=new Set();
  const open=()=>{if(closed||isClosed())invalid();};
  const connection=async()=>{open();try{const value=await readConnection();return bound(value)?{state:'bound',sessionId:value.sessionId,bindingKey:value.bindingKey}:standaloneStates.has(value?.state)?{state:'unbound'}:{state:'unknown'};}catch{return{state:'unknown'};}};
  // Diagnostics may use the strictly derived shared Owner route. Account
  // credentials and source operations retain their existing legacy binding.
  const summaryConnection=async()=>{open();try{const value=await readSummaryConnection();return bound(value)?{state:'bound',sessionId:value.sessionId,bindingKey:value.bindingKey}:{state:'unknown'};}catch{return{state:'unknown'};}};
  const check=async expected=>{open();if(!same(expected,await connection()))invalid();};
  const summaryProbe=createContextSummaryProbe({summarize:summarizeSynthetic,timeoutMs:summaryCheckTimeoutMs,guard:async input=>{
    if(closed||isClosed())rejectSummaryProbe('closed');if(!await canRun())rejectSummaryProbe('paused');const expected=await summaryConnection();
    if(!bound(expected))rejectSummaryProbe('binding_unavailable');if(!matchesBindingRevision(input,expected))rejectSummaryProbe('binding_changed');
    // The probe must not activate/resume a session just to run a diagnostic.
    const owner=resolveOwner(expected.sessionId);
    if(!owner||owner.sessionId!==expected.sessionId||typeof owner.cwd!=='string'||!owner.cwd.startsWith('/'))rejectSummaryProbe('owner_unavailable');
    if(!same(expected,await summaryConnection()))rejectSummaryProbe('binding_changed');if(!await canRun())rejectSummaryProbe('paused');
  }});
  async function readyOwner(expected){
    let owner=resolveOwner(expected.sessionId);
    if(!owner&&typeof activateOwner==='function'){
      await activateOwner(expected.sessionId);
      await check(expected);
      owner=resolveOwner(expected.sessionId);
    }
    if(!owner||owner.sessionId!==expected.sessionId||typeof owner.cwd!=='string'||!owner.cwd.startsWith('/'))invalid();
    await check(expected);
    return owner;
  }
  function safeAccountAuthAttempt(value){
    if(!value||typeof value!=='object')return null;
    if(value.status!=='succeeded'&&value.status!=='failed')return null;
    return{status:value.status,...(typeof value.at==='string'&&value.at.length<=40?{at:value.at}:{})};
  }
  function authStatus(controller=googleAuth){
    const status=controller?.status?.()??{};
    const attempt=controller===googleSuiteAuth
      ?safeGoogleAuthAttempt(status.lastAttempt)
      :(controller===flomoAuth||controller===didaAuth)?safeAccountAuthAttempt(status.lastAttempt):null;
    return{clientConfigured:status.clientConfigured===true,refreshConfigured:status.refreshConfigured===true,authInProgress:status.authInProgress===true,...(attempt?{lastAttempt:attempt}:{}),...(typeof status.expiresAt==='string'&&status.expiresAt.length<=40?{expiresAt:status.expiresAt}:{})};
  }
  async function snapshot(){
    const current=await connection();
    const summaryCurrent=await summaryConnection();
    const owner=bound(current)?{sessionId:current.sessionId}:null;
    const value=await context.snapshot(owner);
    open();
    const summaryAfter=await summaryConnection();
    const summaryRevision=bindingRevision(summaryCurrent)===bindingRevision(summaryAfter)?bindingRevision(summaryAfter):null;
    const after=await connection();
    if(bindingRevision(current)!==bindingRevision(after))invalid();
    const mcpStatus=googleMcpAccounts?.status?.()??{configured:false,protocol:'google-workspace-mcp',services:['gmail','calendar','docs','sheets','slides'],enabledServices:[],accounts:[]};
    return{bindingRevision:bindingRevision(current),summaryBindingRevision:summaryRevision,sources:value.sources,googleAuth:authStatus(),...(googleCalendarAuth?{googleCalendarAuth:authStatus(googleCalendarAuth)}:{}),...(googleSuiteAuth?{googleSuiteAuth:{...authStatus(googleSuiteAuth),grantedSources:['gmail','calendar','drive'].filter(source=>googleSuiteAuth.status?.().grantedSources?.includes(source))}}:{}),googleWorkspaceMcp:mcpStatus,...(flomoAuth?{flomoAuth:authStatus(flomoAuth)}:{}),...(didaAuth?{didaAuth:authStatus(didaAuth)}:{})};
  }
  async function checkAuthorization(input){
    if(!Number.isFinite(authCheckTimeoutMs)||authCheckTimeoutMs<=0||authCheckTimeoutMs>30000)invalid();
    const controller=new AbortController(),signal=controller.signal,timer=setTimeout(()=>controller.abort(),authCheckTimeoutMs);
    const live=()=>{if(signal.aborted)invalid();};
    const bounded=fn=>new Promise((resolve,reject)=>{
      if(signal.aborted){reject(new Error('cancelled'));return;}
      const stop=()=>reject(new Error('cancelled'));signal.addEventListener('abort',stop,{once:true});
      Promise.resolve().then(()=>{live();return fn();}).then(value=>{signal.removeEventListener('abort',stop);if(signal.aborted)reject(new Error('cancelled'));else resolve(value);},error=>{signal.removeEventListener('abort',stop);reject(error);});
    });
    try{
      if(!await bounded(canRun))invalid();
      const expected=await bounded(connection);live();if(!bound(expected)||!matchesBindingRevision(input,expected))invalid();
      const owner=await bounded(()=>readyOwner(expected)),source=input.source;
      const initial=await bounded(()=>context.snapshot(owner));
      if(!initial.sources?.some(item=>item.id===source&&item.configured===true&&item.enabled===true))invalid();
      await bounded(()=>check(expected));
      const grant=await bounded(()=>context.authorization(owner,[source]));
      const guard=async()=>{
        live();await bounded(()=>check(expected));if(!await bounded(canRun))invalid();
        if(await bounded(()=>context.authorization(owner,[source]))!==grant)invalid();live();
        if(context.assertAuthorization(owner,[source],grant)!==true)invalid();
        await bounded(()=>check(expected));live();return true;
      };
      await guard();
      if(input.action==='check_read'){
        let result,code,stage,readDiagnostic,authDiagnostic;const limit=source==='gmail'?1:2;
        try{
          let query;
          if(source==='flomo')query={action:'query',source,operation:'search',query:input.query,limit:2,userRequested:true,signal};
          else if(source==='gmail')query={action:'query',source,operation:'search',query:'subject:DeepSeek',limit:1,userRequested:true,signal};
          else{const start=new Date(readCheckClock());if(!Number.isFinite(start.getTime()))invalid();const end=new Date(start.getTime()+86400000);if(!Number.isFinite(end.getTime()))invalid();query={action:'query',source,operation:'upcoming',from:start.toISOString(),to:end.toISOString(),limit:2,userRequested:true,signal};}
          const value=await bounded(()=>context.act(owner,query));
          if(value?.source!==source||!Array.isArray(value.items)||typeof value.truncated!=='boolean'){code='CONTEXT_PROTOCOL_INVALID';stage='projection';}
          else if(value.items.length>limit){code='CONTEXT_SCOPE_VIOLATION';stage='projection';}
          else result={source,readAvailable:true,returnedCount:value.items.length,truncated:value.truncated};
        }catch(error){code=readErrors.has(error?.code)?error.code:'CONTEXT_UNAVAILABLE';if(readStages.has(error?.readStage))stage=error.readStage;readDiagnostic=safeGoogleReadDiagnostic(error?.readDiagnostic);if(error?.authDiagnostic!==undefined)authDiagnostic=safeAuthDiagnostic(error.authDiagnostic);}
        await guard();return result??{source,readAvailable:false,code,...(stage?{stage}:{}),...(readDiagnostic?{readDiagnostic}:{}),...(authDiagnostic?{authDiagnostic}:{})};
      }
      let available=false,diagnostic;
      try{
        const settings={signal,authorizeMutation:guard};
        const token=await bounded(()=>source==='calendar'?checkCalendarToken?.(settings):flomoAuth?.getToken?.(settings));
        available=typeof token==='string'&&token.length>0&&token.length<=8192&&!/[\r\n]/u.test(token);
        if(!available)diagnostic={stage:'parse'};
      }catch(error){diagnostic=safeAuthDiagnostic(error?.authDiagnostic);}
      await guard();return{source,tokenAvailable:available,...(!available?{diagnostic}:{})};
    }finally{clearTimeout(timer);controller.abort();}
  }
  return{
    snapshot,
    async action(input){
      open();
      if(!input||typeof input!=='object'||Array.isArray(input))invalid();
      const keys=Object.keys(input).filter(key=>key!=='expectedBindingRevision');
      if(['google_authorize','google_calendar_authorize','google_suite_authorize','flomo_authorize','dida_authorize'].includes(input.action)){
        if(keys.length!==1||!await canRun())invalid();
      }else if(input.action==='google_mcp_authorize'){
        if(keys.some(key=>!['action','loginHint','addAccount'].includes(key))||!await canRun())invalid();
        if(Object.hasOwn(input,'loginHint')&&(typeof input.loginHint!=='string'||input.loginHint.length>254||/[\u0000-\u001f\u007f]/u.test(input.loginHint)))invalid();
        if(Object.hasOwn(input,'addAccount')&&typeof input.addAccount!=='boolean')invalid();
      }else if(input.action==='google_mcp_toggle_service'){
        if(keys.length!==4||typeof input.accountId!=='string'||!input.accountId||typeof input.service!=='string'||typeof input.enabled!=='boolean')invalid();
      }else if(input.action==='google_mcp_disconnect'){
        if(keys.length!==2||typeof input.accountId!=='string'||!input.accountId)invalid();
      }else if(input.action==='check_summary'){
        if(keys.some(key=>!['action','preset'].includes(key))||typeof input.expectedBindingRevision!=='string'||Object.hasOwn(input,'preset')&&!['basic','five_source_complex','five_source_changed'].includes(input.preset))invalid();
      }else if(input.action==='check_authorization'){
        if(keys.length!==2||!keys.includes('source')||!['calendar','flomo'].includes(input.source)||typeof input.expectedBindingRevision!=='string')invalid();
      }else if(input.action==='check_read'){
        if(typeof input.expectedBindingRevision!=='string'||!['calendar','flomo','gmail'].includes(input.source)||!keys.includes('source'))invalid();
        if(['flomo','gmail'].includes(input.source)?(keys.length!==3||input.query!==(input.source==='gmail'?'subject:DeepSeek':'DeepSeek')):(keys.length!==2||Object.hasOwn(input,'query')))invalid();
      }else if(!['connect','disconnect'].includes(input.action)||keys.length!==2||!keys.includes('source')||!sourceIds.has(input.source))invalid();
      if(input.action==='connect'&&!await canRun())invalid();
      if(input.action==='check_summary')return summaryProbe.check(input);
      if(['check_authorization','check_read'].includes(input.action))return checkAuthorization(input);
      const expected=await connection();
      let owner=null,expectedBinding=null;
      if(bound(expected)){
        if(!matchesBindingRevision(input,expected))invalid();
        owner=await readyOwner(expected);
        expectedBinding={sessionId:expected.sessionId,bindingKey:expected.bindingKey};
      }else if(standalone(expected)){
        if(Object.hasOwn(input,'expectedBindingRevision'))invalid();
      }else{
        invalid();
      }
      if(['google_authorize','google_calendar_authorize','google_suite_authorize','flomo_authorize','dida_authorize'].includes(input.action)){
        if(!await canRun())invalid();
        await check(expected);
        const controller={google_authorize:googleAuth,google_calendar_authorize:googleCalendarAuth,google_suite_authorize:googleSuiteAuth,flomo_authorize:flomoAuth,dida_authorize:didaAuth}[input.action];
        if(typeof controller?.start!=='function')invalid();
        if(input.action==='google_suite_authorize'&&typeof checkGoogleConnection==='function'){
          const checkController=new AbortController();connectionChecks.add(checkController);
          try{if(await checkGoogleConnection({signal:checkController.signal})!==true)invalid();}
          catch(failure){await check(expected);if(!await canRun())invalid();await check(expected);throw failure;}
          finally{connectionChecks.delete(checkController);}
          await check(expected);if(!await canRun())invalid();
        }
        const value=await controller.start({authorizeMutation:async()=>{await check(expected);if(!await canRun())invalid();await check(expected);return true;}});
        await check(expected);
        return{url:value.url,expiresAt:value.expiresAt};
      }
      if(input.action==='google_mcp_authorize'){
        if(!await canRun())invalid();
        await check(expected);
        if(typeof googleMcpAccounts?.start!=='function')invalid();
        if(typeof checkGoogleConnection==='function'){
          const checkController=new AbortController();connectionChecks.add(checkController);
          try{if(await checkGoogleConnection({signal:checkController.signal})!==true)invalid();}
          catch(failure){await check(expected);if(!await canRun())invalid();await check(expected);throw failure;}
          finally{connectionChecks.delete(checkController);}
          await check(expected);if(!await canRun())invalid();
        }
        const value=await googleMcpAccounts.start({loginHint:input.loginHint,addAccount:input.addAccount,authorizeMutation:async()=>{await check(expected);if(!await canRun())invalid();await check(expected);return true;}});
        await check(expected);
        return{status:'started',protocol:value.protocol,url:value.url,expiresAt:value.expiresAt,expiresIn:value.expiresIn};
      }
      if(input.action==='google_mcp_toggle_service'){
        await check(expected);
        if(typeof googleMcpAccounts?.toggleService!=='function')invalid();
        await googleMcpAccounts.toggleService(input.accountId,input.service,input.enabled,{authorizeMutation:async()=>{await check(expected);return true;}});
        await check(expected);
        return snapshot();
      }
      if(input.action==='google_mcp_disconnect'){
        await check(expected);
        if(typeof googleMcpAccounts?.disconnect!=='function')invalid();
        await googleMcpAccounts.disconnect(input.accountId,{authorizeMutation:async()=>{await check(expected);return true;}});
        await check(expected);
        return snapshot();
      }
      await context.act(owner,{action:input.action,source:input.source,userRequested:true,...(expectedBinding?{expectedBinding}:{}),authorizeMutation:async()=>{await check(expected);return true;}});
      await check(expected);
      return snapshot();
    },
    close(){closed=true;for(const controller of connectionChecks)controller.abort();connectionChecks.clear();summaryProbe.close();},
  };
}

/** Registration only uses the carrier's authenticated owner connection layer. */
export function registerContextRoute(ctx,adapter){
  const connection=ctx.get('connection');
  if(typeof connection?.fetch?.register!=='function')return null;
  const stop=connection.fetch.register({path:'/api/project_companion/context',methods:['GET','POST'],requestBody:'buffered',async fetch(request){
    const json=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
    try{
      if(request.method==='GET')return json(await adapter.snapshot());
      if(request.method!=='POST')return json({error:'不支持此方法。'},405);
      if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')return json({error:'请使用 JSON 请求。'},415);
      const length=request.headers.get('Content-Length');
      if(length&&(!/^\d+$/.test(length)||Number(length)>4096))return json({error:'请求过大。'},413);
      const body=await request.text();
      if(Buffer.byteLength(body)>4096)return json({error:'请求过大。'},413);
      return json(await adapter.action(JSON.parse(body)));
    }catch(error){if(error?.code==='SUMMARY_PROBE_UNAVAILABLE'&&Object.hasOwn(summaryProbeHints,error.summaryProbeStage))return json({code:'SUMMARY_PROBE_UNAVAILABLE',stage:error.summaryProbeStage,error:summaryProbeHints[error.summaryProbeStage]},409);if(error?.code==='GOOGLE_CONNECTION_UNAVAILABLE')return json({code:'GOOGLE_CONNECTION_UNAVAILABLE',error:'尚未打开 Google 授权：本机暂时连不到授权交换接口。已有连接保留，请稍后再点连接；不会自动重复授权。'},503);return json({error:'未完成连接，请刷新状态后重新登录；未自动重试。'},400);}
  }});
  if(typeof stop==='function'&&typeof ctx.effect==='function')ctx.effect(()=>stop);
  return stop;
}
