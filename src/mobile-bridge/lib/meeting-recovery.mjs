// An uploaded recording is durable before speech recognition is even scheduled.
// The journal only references files in the bridge's existing attachment store.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { publishPrivateFile, readOwnedJson, readOwnedFile } from './dsh-storage.mjs';
import { resolveAttachmentForStreaming } from './media-inbox.mjs';

const run = promisify(execFile);
const recording = /^att-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.(wav|mp3|m4a|aac|ogg|flac|opus)$/;
const validId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const fail = (code, status=400) => { throw Object.assign(new Error(code), {code,status}); };
const timestamp = () => new Date().toISOString();

function audio(stateDir, fileName) {
  const match = typeof fileName==='string' && recording.exec(fileName);
  if (!match) fail('invalid_recording');
  const file = resolveAttachmentForStreaming(stateDir,fileName);
  if (!file || file.kind!=='audio' || file.sizeBytes<12 ||
      file.attachmentsDir!==path.join(fs.realpathSync(stateDir),'attachments')) fail('recording_unavailable',404);
  const header = Buffer.alloc(12);
  const fd=fs.openSync(file.absPath,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try { fs.readSync(fd,header,0,12,0); } finally { fs.closeSync(fd); }
  const starts = magic => header.toString('ascii',0,magic.length)===magic;
  const mpeg = header[0]===255 && (header[1]&224)===224;
  const supported = {
    wav: starts('RIFF') && header.toString('ascii',8)==='WAVE',
    m4a: header.toString('ascii',4,8)==='ftyp', mp3: starts('ID3') || mpeg,
    aac: mpeg, flac: starts('fLaC'), ogg: starts('OggS'), opus: starts('OggS'),
  };
  if (!supported[match[2]]) fail('invalid_recording');
  return {id:match[1],file:file.absPath};
}

async function transcribeLocal(file,signal) {
  const bin = process.env.DOT_WHISPER_BIN, model = process.env.DOT_WHISPER_MODEL;
  if (![bin,model].every(p=>p && path.isAbsolute(p) && fs.statSync(p,{throwIfNoEntry:false})?.isFile()))
    fail('local_transcriber_unavailable',503);
  const options={signal,timeout:30*60_000,maxBuffer:4*1024*1024,windowsHide:true,killSignal:'SIGKILL'};
  let scratch;
  try {
    if (process.platform==='darwin' && /\.(m4a|aac)$/.test(file)) {
      scratch=await fs.promises.mkdtemp(path.join(os.tmpdir(),'dot-audio-'));
      const wav=path.join(scratch,'audio.wav');
      await run('/usr/bin/afconvert',['-f','WAVE','-d','LEI16@16000','-c','1',file,wav],options);
      file=wav;
    }
    const {stdout}=await run(bin,['-m',model,'-l','auto','-nt','-np','-ng','-t','2','-f',file],options);
    return stdout.trim();
  } finally {
    if (scratch) await fs.promises.rm(scratch,{recursive:true,force:true});
  }
}

export function createMeetingRecovery({stateDir,transcribe=transcribeLocal}) {
  const root=path.join(stateDir,'meetings');
  const journal=id=>path.join(root,id+'.json');
  const queue=new Set();
  let running=false, closed=false;
  const controller=new AbortController();
  function load(id) {
    if (typeof id!=='string' || !validId.test(id)) fail('invalid_meeting');
    const row=readOwnedJson(stateDir,journal(id),64*1024);
    if (row && (row.id!==id || recording.exec(row.fileName)?.[1]!==id ||
        typeof row.createdAt!=='string' || !Number.isFinite(Date.parse(row.createdAt)))) fail('invalid_recording');
    return row;
  }
  function write(row,patch) {
    const next={...row,...patch,updatedAt:timestamp()};
    publishPrivateFile(stateDir,journal(row.id),JSON.stringify(next));
    return next;
  }
  function list() {
    let names;
    try {
      if (!fs.lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) return [];
      names=fs.readdirSync(root);
    } catch { fail('recordings_unavailable',503); }
    const rows=[];
    for (const name of names) {
      if (!name.endsWith('.json') || !validId.test(name.slice(0,-5))) continue;
      try { const row=load(name.slice(0,-5)); if (row) rows.push(row); }
      catch { /* One damaged entry must not stop recovery of unrelated recordings. */ }
    }
    return rows.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  function enqueue(id) {
    queue.add(id);
    if (!running && !closed) {
      running=true;
      setImmediate(drain);
    }
  }
  async function drain() {
    try {
      for (const id of queue) {
        queue.delete(id);
        if (closed) break;
        let row;
        try {
          row=load(id);
          if (row?.status!=='queued') continue;
          row=write(row,{status:'transcribing',attempts:row.attempts+1});
          const {file}=audio(stateDir,row.fileName);
          const text=await transcribe(file,controller.signal);
          if (closed) break;
          if (typeof text!=='string' || !text.trim()) fail('no_speech');
          publishPrivateFile(stateDir,path.join(root,id+'.txt'),text.trim());
          write(row,{status:'ready',error:undefined});
        } catch (err) {
          if (!row || closed) continue;
          const error=['recording_unavailable','local_transcriber_unavailable','no_speech'].includes(err.code)
            ? err.code : 'transcription_failed';
          // Never expose local paths, recognizer output or command arguments.
          try { write(row,{status:'needs_retry',error}); } catch { /* Last durable row survives. */ }
        }
      }
    } finally { running=false; }
  }
  function start() {
    let rows;
    try { rows=list(); } catch { return; } // A damaged directory cannot block bridge startup.
    for (let row of rows.reverse()) {
      try {
        if (row.status==='transcribing') {
          if (row.recovering) {
            write(row,{status:'needs_retry',error:'interrupted'});
            continue;
          }
          row=write(row,{status:'queued',recovering:true});
        }
        if (row.status==='queued') enqueue(row.id);
      } catch { /* Leave unreadable journals intact. */ }
    }
  }
  function handle({action,id,fileName,title,transcribe:requested}) {
    if (closed) fail('stopped',503);
    if (action==='list') return {meetings:list()};
    if (action==='save') {
      const checked=audio(stateDir,fileName);
      id=checked.id;
      let row=load(id);
      if (!row) row=write({id,fileName,attempts:0,createdAt:timestamp()},{
        title:String(title || '会议录音').replace(/[\u0000-\u001f]/g,' ').trim().slice(0,120),
        status:'saved',
      });
      if (row.fileName!==fileName) fail('recording_changed',409);
      if (requested!==true || row.status!=='saved') return {meeting:row};
      action='transcribe';
    }
    const row=load(id);
    if (!row) fail('meeting_not_found',404);
    if (action==='get') {
      if (row.status==='ready') {
        const text=readOwnedFile(stateDir,path.join(root,id+'.txt'),4*1024*1024);
        if (!text) fail('transcript_unavailable',404);
        return {meeting:{...row,transcript:text.bytes.toString('utf8')}};
      }
      return {meeting:row};
    }
    if (action!=='retry' && action!=='transcribe') fail('invalid_operation');
    if (['queued','transcribing','ready'].includes(row.status)) return {meeting:row};
    if (row.status==='needs_retry' && action!=='retry') fail('retry_required',409);
    const next=write(row,{status:'queued',recovering:undefined,error:undefined});
    enqueue(id);
    return {meeting:next};
  }
  return {start,handle,stop(){closed=true;queue.clear();controller.abort();}};
}
