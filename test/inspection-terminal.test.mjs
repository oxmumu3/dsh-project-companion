import test from 'node:test';
import { createStage4ProactivePulse } from '../src/mobile-bridge/lib/proactive-pulse.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runDshHeadlessTurn } from '../src/mobile-bridge/lib/dsh-runtime-runner.mjs';
import { runLocalChiefWake } from '../src/mobile-bridge/lib/proactive-chief.mjs';

const event = { id: 'source', source: 'workspace', key: 'change-1', text: '借用录音设备需要授权。' };
const row = { id:'e0', revision:1, disposition:'decision', priority:'high', title:'录音设备待更换',
  summary:'需要授权借用替代设备。', text:'本场录制前需决定。', quickReplies:['借用','改期'] };
const card = JSON.stringify({ items:[row] });
const toolMarkup = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="read">\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
const frames = (last, final=last) => [
  {type:'status',phase:'step_start',turn:1,step:1},
  {type:'text',text:'我先核对设备记录。'},
  {type:'tool_call',tool:'read',input:{},callId:'c1'},
  {type:'tool_result',tool:'read',status:'completed',callId:'c1'},
  {type:'status',phase:'step_start',turn:1,step:2},
  {type:'text',text:last},
  {type:'final',reason:{kind:'completed'},text:final},
];

function run(opts, events) {
  return runDshHeadlessTurn({...opts,spawnImpl:()=>{
    const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
    child.stdin.on('finish',()=>{
      child.stdout.end([{type:'session',sessionId:opts.sessionId}, ...events].map(x=>JSON.stringify(x)).join('\n')+'\n');
      child.stderr.end();
      setImmediate(()=>child.emit('close',0));
    });
    return child;
  }});
}
function inspect(events) {
  return runLocalChiefWake({
    store:{state:{messages:[]},trackingItems:{list:()=>[]}},
    runner:opts=>run(opts,events), events:[event],
  });
}

test('a textual tool request is not a notification or an acknowledgement',async()=>{
  for (const text of [toolMarkup, '请稍等\n'+toolMarkup, '<tool_call>{"name":"read"}</tool_call>',
    '<||DSML||calls>', toolMarkup+'\n'+card]) {
    const result = await inspect([{type:'text',text},{type:'final',text}]);
    assert.equal(result.action,'failed');
    assert.equal(result.error,'unexecuted_tool_request');
    assert.equal(result.items,undefined);
    assert.equal(result.text,undefined);
  }
});

test('local inspections consume only terminal evidence, ordinary chat keeps the stream',async()=>{
  for(const input of [frames(card),frames('片段',card),frames(card,null)]) {
    const result = await inspect(input);
    assert.equal(result.structured,true);
    assert.equal(result.items.length,1);
    const item = result.items[0];
    assert.equal(item.surface,'card');
    assert.equal(item.advisorItem.disposition,'decision');
    assert.equal(item.sourceEventKey,event.key);
    assert.deepEqual(item.quickReplies,row.quickReplies);
    assert.equal(item.text,row.text);
  }
  const chat = await run({sessionId:'normal'},frames('已经核实。'));
  assert.equal(chat.replyText,'我先核对设备记录。已经核实。');
});

test('an empty or truncated last step cannot send or settle an earlier draft',async()=>{
  for(const last of [
    [{type:'final',text:''}],
    [{type:'text',text:card,truncated:true},{type:'final'}],
    [{type:'text',text:card},{type:'tool_call',tool:'read',callId:'c2'},{type:'final'}],
  ]) {
    const result = await inspect([...frames('').slice(0,5),...last]);
    assert.equal(result.action,'failed');
    assert.equal(result.items,undefined);
  }
});

test('a valid final response still obeys the source and revision contract',async()=>{
  const bad=JSON.stringify({items:[{...row,id:'e9'}]});
  assert.equal((await inspect(frames(card,bad))).action,'failed');
  assert.equal((await inspect(frames(card,'[[PROACTIVE_SILENT]]'))).action,'silent');
});


test('an unexecuted call cannot consume the cursor, a partial result retries only omitted files',async()=>{
  const delivered=[], asked=[], ledger={};
  const pulse=createStage4ProactivePulse({
    ledger,readers:{workspace:{
      includeInitial:true,readCursor:async()=>({token:'revision-2'}),
      readDelta:async()=>['a','b','c'].map(id=>({id,kind:'workspace',state:'rev'+id,text:'核对 '+id})),
    }},
    runLocalWake:async args=>{
      asked.push(args.events.map(e=>e.id));
      const text=asked.length===1?toolMarkup:asked.length===2
        ?JSON.stringify({items:[row,{id:'e1',action:'silent'}]}):card;
      return runLocalChiefWake({...args,store:{state:{messages:[]},trackingItems:{list:()=>[]}},
        runner:async()=>({ok:true,replyText:text})});
    },
    deliverProactiveMessage:async msg=>{delivered.push(msg);return {ok:true,messageId:msg.id};},
  });
  const start=+new Date(2026,11,22,10);
  for(const minutes of [0,2,14,16,28,30,42,44]) await pulse.tick({now:new Date(start+minutes*60000)});
  assert.deepEqual(asked,[['a','b','c'],['a','b','c'],['c']]);
  assert.equal(new Set(delivered.map(m=>m.id)).size,2);
  assert.equal(delivered.length,2);
  assert.equal(ledger.cursors.workspace.token,'revision-2');
});
