// Only public display strings and timestamps cross the mobile boundary. A
// cursor proves a change check, never the contents or delivery of a message.
const titles = {
  google_suite:'Google 连接', gmail:'邮件', calendar:'日历', drive:'云盘',
  docs:'文档', sheets:'表格', slides:'演示文稿', eventkit:'手机日程与提醒快照',
  workspace:'已授权项目进度', desktop:'电脑待确认快照', dida:'滴答清单', flomo:'浮墨',
  preparation:'准备稿关联资料',
};
export function reviewJournal(ledger, entries) {
  const log = ledger.reviewSources ??= {};
  return {
    record(source, state, now, reason) {
      if (!entries.has(source) || !Object.hasOwn(titles,source)) return;
      const checkedAt = now.toISOString();
      const lastSuccessAt = state === 'checked' ? checkedAt : log[source]?.lastSuccessAt;
      log[source] = {id:source,title:titles[source],state,checkedAt,reason,...(lastSuccessAt ? {lastSuccessAt} : {})};
    },
    receipts() {
      return Object.keys(titles).filter(id=>entries.has(id) && log[id]).map(id=>({...log[id]}));
    },
  };
}

function domain(message) { return message.privacyScope || 'local'; }
function time(row) { return Date.parse(row?.createdAt) || 0; }
function display(text) { return typeof text === 'string' ? text.trim().slice(0,1200) : ''; }

export function canRestoreDecision(message, current, messages, now = Date.now()) {
  const card = message.advisorItem;
  if (card?.disposition !== 'decision' || current?.status !== 'open' || current.revision !== Number(card.revision)
      || !card.id || card.id.startsWith('event-') || current.id !== card.id) return false;
  if ([card.expiresAt,current.dueAt].some(date=>date && !(Date.parse(date)>now))) return false;
  return messages.findLast(m=>domain(m)===domain(message) && m.advisorItem?.id===card.id)?.id === message.id
    && !messages.some(m=>m.role==='user' && m.replyToMessageId===message.id);
}

function nextCheck(current) {
  if (!current || current.status==='done') return '不再自动复查';
  if (current.followUpState==='paused') return '复查已暂停，等你重新安排';
  if (current.followUpState==='scheduled' && current.followUpAt) {
    return '下次复查 ' + new Date(current.followUpAt).toLocaleString('zh-CN',{hour12:false,timeZoneName:'short'});
  }
  return '等新进展，暂无定时复查';
}

// Reconstruct from the persisted card and its explicit reply links. A
// neighbouring message, identical title or another privacy lane is never proof.
export function followThrough({messages,lookup,subject,documentFor=()=>null}) {
  const threads = new Map(), replies = new Map();
  for (const m of messages) {
    if (m.role==='assistant' && m.advisorItem?.id) {
      const key=subject(domain(m),m.advisorItem.id);
      if (!threads.has(key)) threads.set(key,[]);
      threads.get(key).push(m);
    } else if (m.replyToMessageId) {
      if (!replies.has(m.replyToMessageId)) replies.set(m.replyToMessageId,[]);
      replies.get(m.replyToMessageId).push(m);
    }
  }
  const rows = [];
  for (const [id,cards] of threads) {
    let decision;
    for (const card of cards.sort((a,b)=>time(a)-time(b))) {
      const scope=domain(card), item=card.advisorItem;
      const chain=(replies.get(card.id) || []).filter(m=>domain(m)===scope).sort((a,b)=>time(a)-time(b));
      const answer=chain.findLast(m=>m.role==='user');
      if (answer) decision=display(answer.text);
      if (!decision) continue;
      const response=answer && chain.findLast(m=>m.role==='assistant' && time(m)>=time(answer) &&
        (!m.replyToUserMessageId || m.replyToUserMessageId===answer.id));
      const latest=card===cards.at(-1);
      const current=latest ? lookup(item.id,scope) : null;
      const result=display(response?.text || (!answer && item.disposition!=='decision' ? card.text : ''));
      const document=scope==='local' && latest ? documentFor(item.id) : null;
      const status=!latest ? '历史记录' : current?.status==='done' ? '跟进已关闭'
        : !current ? '原事项待核实' : current.followUpState==='paused' ? '复查已暂停'
        : !answer && item.disposition==='decision' ? '有新问题' : result ? '有回复' : '已交代，等回执';
      const updatedAt = new Date(Math.max(time(card),time(response),time(answer),Date.parse(current?.updatedAt)||0)).toISOString();
      rows.push({id,scope,status,decision,updatedAt,sourceMessageId:card.id,
        title:display(card.proactiveTitle || item.title || current?.content || card.text).slice(0,100) || '事项',
        ...(result ? {result} : {}), ...(document ? {documentId:document.id,project:document.projectTag || undefined} : {}),
        ...(latest ? {next:nextCheck(current)} : {})});
    }
  }
  return rows.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,120);
}
