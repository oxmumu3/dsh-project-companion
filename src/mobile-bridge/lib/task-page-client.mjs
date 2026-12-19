// For the local task runner. Keep the page handle on the desktop. Only the
// paired human supplies interactions, never expose this adapter as an LLM tool.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveStateDir } from './config.mjs';

export async function offerTaskPage(page, {
  stateDir = resolveStateDir(), title, signal, isolated = false,
  shareCheckpoint = false, whileWorking, handoff = true, verifyReturn, pollMs = 500,
} = {}) {
  if (isolated!==true || page.openedBy !== 'agent' || !page.targetId ||
      (handoff && typeof verifyReturn!=='function'))
    throw new Error('isolated_agent_page_required');
  const target=page.targetId;
  const origin=new URL(await page.url()).origin;
  if (!origin.startsWith('https://')) throw new Error('https_page_required');
  const {port}=JSON.parse(await readFile(join(stateDir,'butler-endpoint.json'),'utf8'));
  const {bearerToken}=JSON.parse(await readFile(join(stateDir,'config.json'),'utf8'));
  if (!Number.isInteger(port) || !bearerToken) throw new Error('bridge_unavailable');
  const call=async body=>{
    const r=await fetch('http://127.0.0.1:'+port+'/api/task-page/owner',{
      redirect:'error',method:'POST',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearerToken},
      body:JSON.stringify(body),
    });
    if (!r.ok) throw new Error('unavailable_task_page');
    return r.json();
  };
  async function check() {
    signal?.throwIfAborted();
    const url=new URL(await page.url());
    if (target!==page.targetId || url.protocol!=='https:' || url.origin!==origin) throw new Error('page_changed');
  }
  async function frame() {
    await check();
    // In ego lite, a background surface can stop producing rendered frames.
    // Activate this task's tab, capture the visible viewport directly in memory.
    await page.cdp('Page.bringToFront');
    const clip=await page.evaluate(()=>({x:scrollX,y:scrollY,width:innerWidth,height:innerHeight,scale:1}));
    await check();
    const {data}=await page.cdp('Page.captureScreenshot',{
      format:'jpeg',quality:80,captureBeyondViewport:true,clip,
    },{timeout:14000});
    await check();
    return data;
  }
  // Compare with the actual tab once more right before applying a human action.
  // A navigation or viewport change cannot reuse old click coordinates.
  let previous;
  async function act({input:cmd,receipt,generation}) {
    async function current() {
      const state=await send('current',{receipt,generation});
      await check();
      return state.current;
    }
    await check();
    if (cmd.action==='refresh') return true;
    if (previous!==await frame()) return false;
    if (cmd.action==='tap') {
      const [w,h]=await page.evaluate(()=>[innerWidth,innerHeight]);
      if (!await current()) return false;
      await page.mouse.click(Math.floor(w*cmd.x),Math.floor(h*cmd.y),{label:'Apply paired phone tap'});
    } else if (cmd.action==='scroll') {
      if (!await current()) return false;
      await page.mouse.wheel(0,cmd.delta,{label:'Scroll paired task page'});
    } else if (cmd.action==='type') {
      const editable=await page.evaluate(()=>document.activeElement?.matches('input:not([type=file]), textarea, [contenteditable=true]'));
      if (!editable || !await current()) return false;
      await page.keyboard.insertText(cmd.text);
    } else return false;
    return true;
  }
  const {id,producer}=await call({action:'open',title,origin,isolated:true});
  const send=(action,extra={})=>call({action,id,producer,...extra});
  const revoke=()=>void send('close').catch(()=>{});
  signal?.addEventListener('abort',revoke,{once:true});
  try {
    await check();
    if (whileWorking) {
      const keepAlive=setInterval(()=>void send('poll').catch(()=>{}),15000);
      try {
        const outcome=await whileWorking(async () => {
          if (shareCheckpoint!==true) return {published:false};
          await check();
          const sensitive=await page.evaluate(()=>Boolean(document.querySelector(
            'input[type=password], input[autocomplete=one-time-code], input[autocomplete^=cc-]')));
          if (sensitive) return {published:false};
          return send('checkpoint',{share:true,image:await frame()});
        });
        if (!handoff || outcome?.handoff===false) return {id,status:'closed'};
      } finally { clearInterval(keepAlive); }
    }
    if (!handoff) return {id,status:'closed'};
    await check();
    await send('offer');
    let ack={};
    for (;;) {
      await check();
      const result=await send('poll',ack);
      ack={};
      if (result.status==='cancelled') return {id,status:'cancelled'};
      if (result.status==='returned') {
        await check();
        const cleared=await verifyReturn(page);
        await check();
        return {id,status:cleared===true?'verified':'still_blocked'};
      }
      if (result.input) {
        const applied=await act(result);
        previous=await frame();
        ack={applied,receipt:result.receipt,generation:result.generation,frame:previous};
      } else {
        await delay(Math.max(150,pollMs),undefined,{signal});
      }
    }
  } finally {
    signal?.removeEventListener('abort',revoke);
    await send('close').catch(()=>{});
  }
}
