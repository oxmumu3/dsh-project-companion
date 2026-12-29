import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ingestUploadedAttachmentBuffer, openVerifiedRegularFileSync, removeAttachmentFiles,
  resolveAttachmentForStreaming } from './media-inbox.mjs';
import { scanSensitiveOutboundPayload } from './sentinel-guard.mjs';
import { stripForbiddenMarkdown, stripForbiddenTerms } from './router-llm.mjs';
import { GOOGLE_PULSE_SOURCES } from './proactive-watermark.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
export const preparationId = trackingId => 'lib-prep-' + digest(JSON.stringify(['local', trackingId])).slice(0, 32);
const clean = value => typeof value === 'string' ? stripForbiddenTerms(value).replace(/\s+/gu, ' ').trim() : '';
const local = row => row && (!row.scope || row.scope === 'local') && (!row.privacyScope || row.privacyScope === 'local')
  && ![row.source, row.readerSource, row.sourceRef].some(value => GOOGLE_PULSE_SOURCES.has(value));
const unsafe = value => /google_isolated|file:\/\/|\/(?:Users|home|private|var|tmp)\/|[A-Za-z]:\\|(?:javascript|data):|!\[|<\/?(?:script|iframe|img)\b/iu.test(value)
  || scanSensitiveOutboundPayload({payload: {body: value}}).blocked;
const maxBytes = 256 * 1024;

export const PREPARATION_GUIDE = [
  '只为需要准备的重要会议或出行备料。听会只列变化与问题，汇报或谈判先查目标、对方诉求、证据和待定事项，出行核实当地时间、换乘、票据和缺口。普通例会无变化不建文件。',
  '先用 track list 查原事项。新约定先 track upsert --kind meeting --endpoint outcome 并安排出门前复查。改期或换附件沿用原 id 和最新 revision，改期须核实并更新 due-at 和复查时间。取消则关闭跟进。不要按标题合并两场会议。',
  '收到 preparation_change 时先查该事项和原稿，再查最新附件。新增或删除原件都要重新核对，只把仍然可用的来源列入 sources，撤回的内容不要继续沿用。',
  '实读最新原件和原准备稿，核对变化。用 respond --items-stdin 给该追踪项附 preparation 对象，可随 action="silent" 更新。字段 kind (meeting 或 travel)、title、purpose、markdown（只给本人看的完整正文，保留来源和未核实项）、changed（本次变化）、missing（还缺什么）、calendarId（关联日程的本轮 id）、project（已授权工作区原名）、sources（本轮 e0 等编号或已读资料的 {"id":"lib-…","attachmentId":"att-…"} 数组）。',
  '只使用本地已授权资料。无可靠依据的数字、票号与链接留空。禁止将受保护邮件、密钥与本机路径写进文件。无变化不重写；目标改变时重读原件，尊重本人修订。无需写“已保存”，系统会附真实结果。准备稿不等于外发授权。',
].join('\n');

// Source labels are reconstructed from the live local records. Never open a path supplied by the model.
function sourcesFor(store, refs, events, protectedItem) {
  const labels = [], keys = [], references = [];
  if (!Array.isArray(refs) || refs.length > 16) return null;
  for (const ref of refs) {
    if (typeof ref === 'string' && /^e(0|[1-9]\d*)$/.test(ref)) {
      const ev = events[Number(ref.slice(1))];
      if (!local(ev) || !['workspace', 'eventkit', 'dida', 'desktop', 'flomo'].includes(ev.source)) return null;
      if (ev.source === 'eventkit' && ev.kind === 'calendar' && !liveCalendar(store, ev.id)) return null;
      const title = clean(ev.text?.split('\n')[0] || ev.workspace);
      if (!title) return null;
      labels.push(title.slice(0, 120));
      keys.push([ev.source, ev.id, ev.state]);
    } else {
      if (!local(ref) || typeof ref.id !== 'string' || ref.id.startsWith('lib-prep-')) return null;
      const source = store.libraryStore.getRawItem(ref.id);
      const att = source?.primaryAttachment;
      if (!local(source) || !att || !ref.attachmentId || ref.attachmentId !== att.id || protectedItem(source)
          || !resolveAttachmentForStreaming(store.stateDir, att.fileName)) return null;
      labels.push(clean(source.title) + ' · ' + clean(att.displayName));
      keys.push([source.id, att.id]);
      references.push({id:source.id, attachmentId:att.id});
    }
  }
  return { labels, keys, references };
}

// Only observe documents explicitly cited in a still-open preparation. A changed
// attachment must not spend a scheduled review or edit its deadline/revision.
export function changedPreparationSources(store, now, protectedItem) {
  const changed = [];
  for (const item of store.trackingItems.list({scope:'local'})) {
    if (!local(item) || item.followUpState === 'paused' || Date.parse(item.dueAt) <= +now) continue;
    const draft = store.libraryStore.getRawItem(preparationId(item.id));
    const refs = draft?.preparationMeta?.references;
    if (!refs?.length || protectedItem(draft)) continue;
    const updates = [];
    for (const ref of refs) {
      const source = store.libraryStore.getRawItem(ref.id);
      if (source && (!local(source) || protectedItem(source))) continue;
      const attachmentId = source?.primaryAttachment?.id || null;
      if (attachmentId !== ref.attachmentId) updates.push({id:ref.id, attachmentId});
    }
    if (!updates.length) continue;
    changed.push({id:item.id, state:digest(JSON.stringify(updates)), kind:'preparation_change',
      text:JSON.stringify({trackingId:item.id, documentId:draft.id, updates})});
  }
  return changed;
}

function liveCalendar(store, id) {
  if (store.state?.rhythm?.calendarAuthorized !== true) return null;
  const row = store.state.appleCalendarItems?.find(event => event.id === id);
  return local(row) && row.status !== 'cancelled' && !row.isAllDayBirthday ? row : null;
}

function readOriginal(stateDir, item) {
  const file = resolveAttachmentForStreaming(stateDir, item.primaryAttachment.fileName);
  if (!file || !file.fileName.endsWith('.md')) throw new Error('上版准备稿暂不可读，已保留原件');
  const { fd } = openVerifiedRegularFileSync(file.absPath, {
    withinDir: file.attachmentsDir, maxBytes, requireSingleLink: true,
  });
  try { return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(fd)); }
  finally { fs.closeSync(fd); }
}

// If the owner edited a generated paragraph, carry their entire edited version forward verbatim.
// The next refresh replaces only our own known prefix. We do not ask a model to merge private edits.
function preserveEdits(original, previous) {
  if (!original) return '';
  if (previous && digest(original.slice(0, previous.length)) === previous.body) return original.slice(previous.length);
  return '\n---\n\n## 上一版的手动修订（原文保留）\n\n' + original;
}

export function prepareForOwner(store, { item, preparation, events = [], now = new Date(), allowNew = true }, protectedItem) {
  const plan = preparation;
  if (!local(plan) || !['meeting','travel'].includes(plan.kind) || !item?.id || !local(item)) return null;
  const linked = store.trackingItems.get(item.id, {scope: 'local', includeDone: false});
  if (!local(linked) || linked.id !== item.id || linked.revision !== Number(item.revision)
      || linked.status !== 'open' || linked.followUpState === 'paused') return null;
  const id = preparationId(item.id);
  const library = store.libraryStore;
  const prior = library.getRawItem(id);
  if ((!prior && !allowNew) || library.getRemovedItems()[id] || (prior && protectedItem(prior))) return null;
  const calendar = plan.calendarId ? liveCalendar(store, plan.calendarId) : null;
  if (plan.calendarId && !calendar) return null;
  const time = calendar?.startTimestamp || Date.parse(linked.dueAt);
  if (Number.isFinite(time) && time <= now.getTime()) return null;
  const sources = sourcesFor(store, plan.sources ?? [], events, protectedItem);
  if (!sources) return null;
  const projectTag = clean(plan.project);
  if (projectTag && !store.connectorLedger.authorizedWorkspaces().some(ws =>
    (ws.label || ws.title || path.basename(ws.root || '')) === projectTag)) return null;

  const category = plan.kind === 'meeting' ? '会前准备' : '出行准备';
  const title = clean(plan.title || linked.content);
  const purpose = clean(plan.purpose);
  const body = typeof plan.markdown === 'string' && stripForbiddenMarkdown(plan.markdown).trim();
  const missing = clean(plan.missing);
  const change = clean(plan.changed);
  if (!title || !purpose || !body || title.length > 100 || purpose.length > 240 ||
      change.length > 500 || missing.length > 1000 || body.includes('[[PROACTIVE_SILENT]]')) return null;
  const when = Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', {
    dateStyle: 'medium', timeStyle: 'short', hour12: false,
  }) + ' (' + Intl.DateTimeFormat().resolvedOptions().timeZone + ')' : '时间待核实';
  const details = [
    '# ' + title, category + ' · 仅供本人参考', when + (calendar?.subtitle ? ' · ' + clean(calendar.subtitle) : ''),
    '目标　' + purpose, body,
    missing && '## 待核实\n\n' + missing,
    '## 依据\n\n' + [
      ...(calendar ? ['日程 · ' + clean(calendar.title)] : []),
      ...sources.labels,
      ...(!sources.labels.length ? ['未核到其他原件，请核实后再使用。'] : []),
    ].map(label => '- ' + label).join('\n'),
  ].filter(Boolean);
  const basis = digest(JSON.stringify([details, sources.keys]));
  const previous = prior?.preparationMeta;
  const original = prior ? readOriginal(store.stateDir, prior) : '';
  if (previous?.basis === basis && digest(original.slice(0, previous.length)) === previous.body)
    return {id, title: prior.title, current: true};
  if (prior) details.splice(3, 0, '本次变化　' + (change || '资料或安排已更新，可对照上一版。'));
  const generated = details.join('\n\n') + '\n';
  const content = generated + preserveEdits(original, previous);
  if (Buffer.byteLength(content) > maxBytes || unsafe(content) || unsafe(projectTag)) return null;

  const attachment = ingestUploadedAttachmentBuffer({
    stateDir: store.stateDir, bytes: Buffer.from(content), fileName: title + '.md',
    sourceTag: 'owner_preparation', maxBytes, createdAt: now.toISOString(),
  });
  let saved;
  try {
    saved = library.savePreparation({
      id, attachment, category, projectTag, now,
      title: prior && previous?.title !== digest(prior.title) ? prior.title : title,
      summary: prior && previous?.summary !== digest(prior.summary) ? prior.summary : purpose,
      meta: {length: generated.length, body: digest(generated), title: digest(title), summary: digest(purpose),
        basis, references:sources.references},
    });
  } finally {
    if (!saved) removeAttachmentFiles(store.stateDir, attachment.fileName);
  }
  if (!saved) return null;
  store.peerMesh?.recordStandbyMutation?.('library_upsert', library.getRawItem(id));
  return { id, title: saved.title, created: !prior };
}
