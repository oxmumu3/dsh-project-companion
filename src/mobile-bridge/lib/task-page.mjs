// Temporary, owner-published task surfaces. A phone never names a target,
// URL, selector or script. Input is taken once, only for the displayed frame.
import { randomUUID, createHash } from 'node:crypto';

const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const key = () => randomUUID();
const MAX_FRAME = 2 * 1024 * 1024;
const image = (value) => {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_FRAME/3)*4 ||
      !/^[\w+/]+={0,2}$/.test(value)) fail('invalid_frame',400);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_FRAME || bytes.length < 24 || bytes.toString('base64') !== value ||
      !(bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a' || bytes.subarray(0,3).toString('hex') === 'ffd8ff'))
    fail('invalid_frame',400);
  return value;
};
const titleOf = text => String(text || '网页任务').replace(/[\u0000-\u001f\u007f]/gu,' ').slice(0,80);
function input(body) {
  const {action,x,y,delta,text} = body;
  const unit = n => Number.isFinite(n) && n >= 0 && n < 1;
  if (action === 'tap' && unit(x) && unit(y)) return {action,x,y};
  if (action === 'scroll' && Number.isInteger(delta) && Math.abs(delta)<=1000) return {action,delta};
  if (action === 'type' && typeof text === 'string' && text.length>0 && text.length<=256 &&
      !/[\u0000-\u001f\u007f]/.test(text)) return {action,text};
  if (action === 'refresh') return {action};
  fail('invalid_input',400);
}
export function createTaskPages({now=Date.now, identity, announce=()=>{}}) {
  const pages = new Map();
  let closed = false;
  function release(p) {
    p.lease = p.frame = p.input = null;
    p.generation = key();
    p.pending = null;
  }
  function drop(p) {
    release(p);
    p.preview = null;
    pages.delete(p.id);
  }
  function sweep() {
    if (!pages.size) return;
    const t=now();
    let principal;
    try { principal=identity(); }
    catch {
      // A pairing lookup failure must not crash the periodic sweep or leave an old lease active.
      for (const p of pages.values()) drop(p);
      return;
    }
    for (const p of pages.values()) {
      if (p.principal!==principal || t>=p.expires || t-p.online>=45000) drop(p);
      else if (p.lease && (t-p.lastRead>=30000 || t-p.lastInput>=300000)) release(p);
    }
  }
  const interval=setInterval(sweep,10000);
  interval.unref();
  const summary=p=>({id:p.id,title:p.title,origin:p.origin,expiresAt:new Date(p.expires).toISOString(),
    status:p.terminal || (p.lease?'claimed':p.waiting?'waiting':'working'), checkpoint:p.preview?.id??null});
  function find(id) {
    sweep();
    const p=pages.get(id);
    if (!p || closed) fail('page_unavailable',410);
    return p;
  }
  function producer(b) {
    if (closed) fail('page_unavailable',410);
    if (b.action==='open') {
      sweep();
      if (pages.size>=6) fail('busy',429);
      let origin;
      try {origin=new URL(b.origin);} catch {fail('invalid_origin',400);}
      if (origin.protocol!=='https:' || origin.origin!==b.origin || b.isolated!==true) fail('invalid_origin',400);
      const p={id:key(),producer:key(),principal:identity(),title:titleOf(b.title),origin:b.origin,
        online:now(),expires:now()+30*60_000, count:0};
      release(p);
      pages.set(p.id,p);
      return {...summary(p),producer:p.producer};
    }
    const p=find(b.id);
    if (p.producer!==b.producer) fail('not_owner',403);
    p.online=now();
    if (b.action==='close') {drop(p);return {closed:true};}
    if (p.terminal) return summary(p);
    if (b.action==='checkpoint') {
      if (p.waiting || b.share!==true) fail('preview_disabled',403);
      const data=image(b.image);
      const digest=createHash('sha256').update(data).digest('hex');
      if (p.count>=12 || digest===p.preview?.digest || (p.count && now()-p.preview.at<15000))
        return {published:false};
      p.preview={id:key(),image:data,at:now(),digest};
      p.count++;
      return {published:true,checkpoint:p.preview.id};
    }
    if (b.action==='offer' && !p.waiting) {
      p.waiting=true;
      p.preview=null;
      // No image, full URL, lease or page text in the notice.
      announce(p.id);
      return summary(p);
    }
    if (b.action==='current') {
      return {current:Boolean(p.lease && p.pending && b.generation===p.generation && b.receipt===p.pending)};
    }
    if (b.action!=='poll') fail('invalid_operation',400);
    const out={...summary(p),generation:p.generation};
    if (!p.lease) return out;
    if (b.frame && b.generation===p.generation && p.pending && b.receipt===p.pending) {
      p.frame={id:key(),image:image(b.frame),applied:b.applied===true};
      p.pending=null;
    }
    if (!p.pending && !p.frame) {
      out.receipt=p.pending=key();
      out.input=p.input || {action:'refresh'};
      p.input=null;
    }
    return out;
  }
  function mobile(b) {
    if (b.action==='list') {
      sweep();
      return {pages:[...pages.values()].filter(p=>!p.terminal && (p.waiting||p.preview)).map(summary)};
    }
    const p=find(b.id);
    if (p.terminal) fail('page_ended',410);
    if (b.action==='preview' && p.preview) return {...summary(p),image:p.preview.image};
    if (!p.waiting) fail('not_waiting');
    if (b.action==='claim') {
      if (p.lease) fail('already_claimed');
      p.lease=key();
      p.lastRead=p.lastInput=now();
      return {...summary(p),lease:p.lease};
    }
    if (!p.lease || b.lease!==p.lease) fail('claim_required',403);
    p.lastRead=now();
    if (b.action==='frame') return {...summary(p),frame:p.frame};
    if (b.action==='cancel' || b.action==='release') {
      if (b.action==='cancel') p.terminal='cancelled';
      release(p);
      return summary(p);
    }
    if (!p.frame || b.frameId!==p.frame.id) fail('stale_frame');
    if (b.action==='return') {
      p.terminal='returned';
      release(p);
      return summary(p);
    }
    p.input=input(b);
    p.lastInput=now();
    p.frame=null;
    return {accepted:true};
  }
  return {producer,mobile,stop(){closed=true;clearInterval(interval);for(const p of pages.values())drop(p);}};
}
