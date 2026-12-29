/**
 * Clean-room Context-Driven Proactivity & Commitment Continuity Policy for DSH Dot.
 *
 * Distills high-leverage context & proactivity invariants into pure zero-dependency Node ESM:
 * 1. Three-way commitment endpoint contract (`reminder` | `check_in` | `outcome`) & promised deadline lock.
 * 2. Two-phase follow-up compilation (`followUpPlan`: dual-axis Topic vs Entity search split,
 *    `[anchorDate -> now]` live verification window, carried `unresolvedQuestions`, `monitor` vs `due_reminder`).
 * 3. Item <-> Proactive message link specs (`id@revision`) & exact multi-day thread context lookup.
 * 4. Multi-agent attribution guard (isolating unconfirmed Codex/AG/DSH proposals from owner-confirmed decisions,
 *    and stripping attachment/quoted blocks during user quote verification).
 * 5. Constrained-decoder JSON schema sanitizer & local post-decode prose/citation validator.
 */

import { isValidCalendarDate, sliceUnicodeSafe } from './text-hygiene.mjs';

export const VALID_ENDPOINT_KINDS = new Set(['reminder', 'check_in', 'outcome']);
export const VALID_FOLLOW_UP_MODES = new Set(['monitor', 'due_reminder']);
export const VALID_LIVE_SOURCES = new Set([
  'workspace',
  'calendar',
  'reminders',
  'mail',
  'web',
  'sessions',
  'dossiers',
]);
export const VALID_DELIVERABLE_AUDIENCES = new Set(['owner_prep', 'external_share']);
export const VALID_DELIVERABLE_ARTIFACTS = new Set(['none', 'points', 'doc', 'confirm_card']);

function cleanStr(value, max = 300) {
  if (typeof value !== 'string') return '';
  return sliceUnicodeSafe(
    value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim(),
    max,
  );
}

function cleanStrList(raw, { maxItems = 4, maxLen = 160 } = {}) {
  const arr = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' && raw.trim() ? raw.split(/[|;\n]/u) : []);
  const out = [];
  const seen = new Set();
  for (const entry of arr) {
    const clean = cleanStr(entry, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Strictly parses an ISO timestamp while rejecting rolled-over impossible calendar days
 * (e.g. `2026-02-30T10:00:00Z` must NOT roll over into March).
 */
export function parseStrictIsoTimestamp(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value).toISOString() : null;
  }
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (/^\d+$/u.test(trimmed)) {
    const num = Number(trimmed);
    return Number.isFinite(num) ? new Date(num).toISOString() : null;
  }
  const datePrefix = /^(\d{4}-\d{2}-\d{2})(?:[T\s]|$)/u.exec(trimmed);
  if (datePrefix && !isValidCalendarDate(datePrefix[1])) {
    return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/**
 * Normalizes a Tracking Item's commitment endpoint contract:
 * - `reminder`: one-time reminder; closes only after verified outbound delivery receipt.
 * - `check_in`: agreed debrief/follow-up; closes on delivery or silently if user already debriefed in chat.
 * - `outcome`: verified external/work outcome; stays open across acknowledgements, partial progress,
 *   intermediate task completions, and elapsed `dueAt` deadlines until verified evidence or explicit user stop.
 */
export function normalizeEndpointKind(rawEndpointKind, itemKind = 'todo') {
  const candidate = cleanStr(rawEndpointKind, 32).toLowerCase();
  if (VALID_ENDPOINT_KINDS.has(candidate)) return candidate;
  if (itemKind === 'meeting') return 'reminder';
  return 'outcome';
}

/**
 * Compiles or normalizes a structured Two-Phase Follow-Up Prescription (`followUpPlan`).
 * Separates `topicQueries` (what the topic/metric/constraint is) from `entityQueries` (who/which project)
 * so follow-up wakes run targeted checks instead of open-ended guessing.
 */
export function compileFollowUpPlan(rawPlan, fallbackInstruction = null, { anchorDate = null } = {}) {
  let planObj = null;
  if (rawPlan && typeof rawPlan === 'object' && !Array.isArray(rawPlan)) {
    planObj = rawPlan;
  } else if (typeof rawPlan === 'string' && rawPlan.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawPlan);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) planObj = parsed;
    } catch {
      planObj = null;
    }
  }

  const instructionText = cleanStr(fallbackInstruction, 800);
  if (!planObj && !instructionText) return null;

  const rawMode = cleanStr(planObj?.mode, 32).toLowerCase();
  const mode = VALID_FOLLOW_UP_MODES.has(rawMode)
    ? rawMode
    : (/到点必报|准时提醒|due_reminder/iu.test(instructionText) ? 'due_reminder' : 'monitor');

  const topicQueries = cleanStrList(planObj?.topicQueries ?? planObj?.topics, { maxItems: 4, maxLen: 140 });
  const entityQueries = cleanStrList(planObj?.entityQueries ?? planObj?.entities ?? planObj?.who, { maxItems: 4, maxLen: 120 });
  const rawSources = cleanStrList(planObj?.liveSources ?? planObj?.sources, { maxItems: 7, maxLen: 32 })
    .map((s) => s.toLowerCase())
    .filter((s) => VALID_LIVE_SOURCES.has(s));
  const unresolvedQuestions = cleanStrList(
    planObj?.unresolvedQuestions ?? planObj?.questions,
    { maxItems: 4, maxLen: 200 },
  );

  let deliverableSpec = null;
  if (planObj?.deliverableSpec && typeof planObj.deliverableSpec === 'object') {
    const aud = cleanStr(planObj.deliverableSpec.audience, 32).toLowerCase();
    const art = cleanStr(planObj.deliverableSpec.artifactKind, 32).toLowerCase();
    const purpose = cleanStr(planObj.deliverableSpec.purpose, 200);
    if (VALID_DELIVERABLE_AUDIENCES.has(aud) || VALID_DELIVERABLE_ARTIFACTS.has(art) || purpose) {
      deliverableSpec = {
        audience: VALID_DELIVERABLE_AUDIENCES.has(aud) ? aud : 'owner_prep',
        artifactKind: VALID_DELIVERABLE_ARTIFACTS.has(art) ? art : 'points',
        ...(purpose ? { purpose } : {}),
      };
    }
  }

  const resolvedAnchor = parseStrictIsoTimestamp(planObj?.anchorDate ?? anchorDate);
  const note = cleanStr(planObj?.checkNote ?? instructionText, 600);

  if (
    !planObj &&
    topicQueries.length === 0 &&
    entityQueries.length === 0 &&
    unresolvedQuestions.length === 0 &&
    !deliverableSpec
  ) {
    return {
      mode,
      topicQueries: [],
      entityQueries: [],
      liveSources: [],
      unresolvedQuestions: [],
      deliverableSpec: null,
      anchorDate: resolvedAnchor,
      ...(note ? { checkNote: note } : {}),
    };
  }

  return {
    mode,
    topicQueries,
    entityQueries,
    liveSources: rawSources,
    unresolvedQuestions,
    deliverableSpec,
    anchorDate: resolvedAnchor,
    ...(note ? { checkNote: note } : {}),
  };
}

/**
 * Renders a deterministic execution prescription block for due follow-up items during a proactive wake.
 */
export function renderFollowUpExecutionDirective(dueFollowUps = [], now = new Date()) {
  if (!Array.isArray(dueFollowUps) || dueFollowUps.length === 0) return '';
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const entries = dueFollowUps.map((item) => {
    const plan = item.followUpPlan || compileFollowUpPlan(null, item.followUpInstruction, {
      anchorDate: item.updatedAt || item.createdAt,
    });
    const windowStart = plan?.anchorDate || item.updatedAt || item.createdAt || null;
    return {
      id: item.id,
      revision: item.revision ?? 1,
      notifySpec: `${item.id}@${item.revision ?? 1}`,
      endpointKind: item.endpointKind || normalizeEndpointKind(null, item.kind),
      mode: plan?.mode || 'monitor',
      liveWindow: windowStart ? { from: windowStart, to: nowIso } : { to: nowIso },
      ...(plan?.topicQueries?.length ? { topicQueries: plan.topicQueries } : {}),
      ...(plan?.entityQueries?.length ? { entityQueries: plan.entityQueries } : {}),
      ...(plan?.liveSources?.length ? { liveSources: plan.liveSources } : {}),
      ...(plan?.unresolvedQuestions?.length ? { unresolvedQuestions: plan.unresolvedQuestions } : {}),
      ...(plan?.deliverableSpec ? { deliverableSpec: plan.deliverableSpec } : {}),
      ...(plan?.checkNote || item.followUpInstruction
        ? { checkNote: plan?.checkNote || item.followUpInstruction }
        : {}),
    };
  });

  const escaped = JSON.stringify(entries)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

  return [
    '<compiled_follow_up_prescriptions>',
    escaped,
    '</compiled_follow_up_prescriptions>',
    '执行约束：按上方每条到期处方定向核查 `liveWindow` 时间窗内的活源（先分路查 `topicQueries` 议题与 `entityQueries` 主体，逐项核实 `unresolvedQuestions`）。`mode="monitor"` 无实质新变化必须静默且绝不把临时查源报错当新闻推给主人；`mode="due_reminder"` 到点必报结论并附所查依据。播报某事项时请附 `--notify-items "<id>@<revision>"`（或 `notifyItems`）。',
  ].join('\n');
}

/**
 * Parses a `--notify-items` spec such as `"trk-123@2"` or `{ id: "trk-123", expectedRevision: 2 }`.
 */
export function parseNotifyItemSpec(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') {
    const id = cleanStr(raw.id, 120);
    if (!id) return null;
    const rev = raw.expectedRevision !== undefined && raw.expectedRevision !== null
      ? Number(raw.expectedRevision)
      : null;
    if (rev !== null && (!Number.isInteger(rev) || rev < 1)) {
      return { id, invalidRevision: true };
    }
    return {
      id,
      expectedRevision: rev,
      closeOnDelivery: raw.closeOnDelivery === true,
    };
  }
  const str = cleanStr(String(raw), 160);
  if (!str) return null;
  const atIdx = str.lastIndexOf('@');
  if (atIdx > 0) {
    const id = cleanStr(str.slice(0, atIdx), 120);
    const revPart = str.slice(atIdx + 1).trim();
    const rev = Number(revPart);
    if (!id || !/^\d+$/u.test(revPart) || !Number.isInteger(rev) || rev < 1) {
      return { id: id || str, invalidRevision: true };
    }
    return { id, expectedRevision: rev, closeOnDelivery: false };
  }
  return { id: str, expectedRevision: null, closeOnDelivery: false };
}

export function normalizeNotifyItemSpecs(rawList) {
  const arr = Array.isArray(rawList)
    ? rawList
    : (typeof rawList === 'string' && rawList.trim()
      ? rawList.split(/[,;\s]+/u).filter(Boolean)
      : []);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const spec = parseNotifyItemSpec(item);
    if (!spec) continue;
    if (seen.has(spec.id)) continue;
    seen.add(spec.id);
    out.push(spec);
    if (out.length >= 16) break;
  }
  return out;
}

/**
 * Looks up exact historical proactive messages sent for `items` (via `notifiedMessageIds`)
 * plus the user's immediate follow-up replies after each sent reminder, across multi-day history.
 * Strictly respects `local` vs `google_isolated` scope boundaries.
 */
export function collectLinkedThreadContext(
  messages = [],
  items = [],
  { scope = 'local', followUpTurns = 3, maxThreads = 8 } = {},
) {
  if (!Array.isArray(messages) || !messages.length || !Array.isArray(items) || !items.length) {
    return [];
  }
  const isGoogle = scope === 'google_isolated';
  const inScope = (msg) => (isGoogle ? msg?.privacyScope === 'google_isolated' : msg?.privacyScope !== 'google_isolated');

  const indexById = new Map();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m?.id && inScope(m)) indexById.set(m.id, i);
  }

  const threads = [];
  for (const item of items) {
    const ids = Array.isArray(item?.notifiedMessageIds) ? item.notifiedMessageIds : [];
    if (!ids.length) continue;
    // Start from newest relevant send, include up to 2 most recent sends per item
    for (const msgId of ids.slice(-2).reverse()) {
      const idx = indexById.get(msgId);
      if (idx === undefined) continue;
      const sentMsg = messages[idx];
      const followUps = [];
      for (let j = idx + 1; j < messages.length && followUps.length < followUpTurns; j += 1) {
        const nextMsg = messages[j];
        if (!nextMsg || !inScope(nextMsg)) continue;
        // Explicit references survive interleaved cards. For item-scoped
        // outreach, an adjacent unthreaded turn cannot stand in for a reply.
        if (sentMsg.advisorItem && nextMsg.replyToMessageId !== msgId) continue;
        if (nextMsg.replyToMessageId && nextMsg.replyToMessageId !== msgId) continue;
        // Stop collecting follow-ups if another unrelated proactive broadcast begins
        if (nextMsg.role === 'assistant' && nextMsg.proactive === true && nextMsg.id !== msgId) break;
        followUps.push({
          role: nextMsg.role,
          at: nextMsg.createdAt || null,
          text: sliceUnicodeSafe(String(nextMsg.text || '').replace(/\s+/gu, ' ').trim(), 280),
        });
      }
      threads.push({
        itemId: item.id,
        itemRevision: item.revision ?? 1,
        messageId: msgId,
        sentAt: sentMsg.createdAt || null,
        title: sentMsg.proactiveTitle || sentMsg.title || '',
        sentText: sliceUnicodeSafe(String(sentMsg.text || '').replace(/\s+/gu, ' ').trim(), 360),
        subsequentConversation: followUps,
      });
      if (threads.length >= maxThreads) return threads;
    }
  }
  return threads;
}

function extractTopicTokens(text) {
  const clean = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const word of clean.match(/[a-z0-9_-]{3,}/gu) || []) {
    tokens.add(word);
  }
  const hanRuns = clean.match(/\p{Script=Han}{2,}/gu) || [];
  for (const run of hanRuns) {
    if (run.length === 2) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

/**
 * Checks whether an `endpointKind === 'check_in'` item was already substantively
 * debriefed/covered by the user in chat after the check-in was scheduled.
 */
export function isCheckInCoveredByUserChat(item, messages = [], { scope = 'local' } = {}) {
  if (!item || item.endpointKind !== 'check_in' || !Array.isArray(messages) || !messages.length) {
    return false;
  }
  const isGoogle = scope === 'google_isolated';
  const sinceMs = Date.parse(item.updatedAt || item.createdAt || '');
  if (!Number.isFinite(sinceMs)) return false;
  const itemTokens = extractTopicTokens(item.content);
  if (itemTokens.size === 0) return false;
  const requiredOverlap = Math.min(2, itemTokens.size);

  for (const msg of messages) {
    if (!msg || msg.role !== 'user') continue;
    const inScope = isGoogle ? msg.privacyScope === 'google_isolated' : msg.privacyScope !== 'google_isolated';
    if (!inScope) continue;
    const msgMs = Date.parse(msg.createdAt || '');
    if (!Number.isFinite(msgMs) || msgMs <= sinceMs) continue;
    const userOwnText = extractVerifiedUserTextOnly(msg.text);
    if (userOwnText.length < 6) continue;
    const msgTokens = extractTopicTokens(userOwnText);
    let hits = 0;
    for (const tok of itemTokens) {
      if (msgTokens.has(tok)) hits += 1;
      if (hits >= requiredOverlap) return true;
    }
  }
  return false;
}

/**
 * Strips attached document bodies, external untrusted blocks, and quoted lines from a
 * user message so uploaded third-party attachments or quoted assistant guesses are NEVER
 * misattributed as the owner's own preference or confirmation during `quotedIn` checks.
 */
export function extractVerifiedUserTextOnly(rawMessageText = '') {
  if (typeof rawMessageText !== 'string' || !rawMessageText) return '';
  let text = rawMessageText;
  // Strip fenced untrusted external content blocks
  text = text.replace(/<external_content\b[^>]*>[\s\S]*?<\/external_content>/giu, ' ');
  text = text.replace(/<untrusted_external_data\b[^>]*>[\s\S]*?<\/untrusted_external_data>/giu, ' ');
  text = text.replace(/<dot_recalled_wiki\b[^>]*>[\s\S]*?<\/dot_recalled_wiki>/giu, ' ');
  text = text.replace(/<dot_living_memory\b[^>]*>[\s\S]*?<\/dot_living_memory>/giu, ' ');
  // Strip `### Attachment:` sections through the next user section or end of message
  text = text.replace(/^#{2,4}\s*Attachment\s*:[\s\S]*$/gimu, ' ');
  // Strip markdown blockquotes (`> ...`) that quote assistant or external text
  text = text
    .split('\n')
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n');
  return text.trim();
}

const UNCONFIRMED_PROPOSAL_STATUSES = new Set([
  'proposed',
  'proposal',
  'candidate',
  'in_review',
  'pending_review',
  'waiting_approval',
  'wait',
  'draft',
]);

const UNCONFIRMED_PROPOSAL_TEXT_RE =
  /(?:候选方案|方案比稿|待(?:主人|用户)?(?:拍板|定稿|审阅|确认)|建议(?:定稿|采用)|尚未定稿|未拍板|propos(?:ed|al)|awaiting\s+(?:review|approval|decision))/iu;

/**
 * Distinguishes unconfirmed multi-agent proposals/guesses (from Codex, Antigravity, Claude,
 * or DSH background workers) from owner-confirmed decisions/facts.
 */
export function classifyAttributionAuthority(entry = {}) {
  if (!entry || typeof entry !== 'object') {
    return { authority: 'owner_confirmed', isProposal: false, agentLabel: '本机', badgePrefix: '' };
  }
  const agentLabel = cleanStr(entry.agent || entry.actor || entry.sourceAgent || '', 32) || 'Agent';
  if (entry.ownerConfirmed === true || entry.confirmedByOwner === true) {
    return { authority: 'owner_confirmed', isProposal: false, agentLabel, badgePrefix: '' };
  }
  const status = cleanStr(entry.status || entry.outcome || entry.kind || '', 40).toLowerCase();
  const body = `${entry.title || ''} ${entry.summary || ''} ${entry.text || ''}`;
  const isProposal =
    entry.ownerConfirmed === false ||
    entry.isProposal === true ||
    entry.actorRole === 'assistant_proposal' ||
    UNCONFIRMED_PROPOSAL_STATUSES.has(status) ||
    (Boolean(entry.agent) && UNCONFIRMED_PROPOSAL_TEXT_RE.test(body));

  if (isProposal) {
    return {
      authority: 'agent_proposal',
      isProposal: true,
      agentLabel,
      badgePrefix: `[待拍板候选 · ${agentLabel}] `,
    };
  }
  return { authority: 'owner_confirmed', isProposal: false, agentLabel, badgePrefix: '' };
}

/**
 * Recursively strips regex `pattern` properties from a JSON Schema before passing it to
 * constrained LLM decoders (which can misapply `\S` or prefix patterns as whole-string
 * 1-character or truncated matches), keeping structural types/enums intact for decoding
 * while delegating string pattern & citation validation to local JS code.
 */
export function sanitizeSchemaForConstrainedDecoder(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForConstrainedDecoder);
  const copy = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'pattern' && typeof value === 'string') continue;
    copy[key] = sanitizeSchemaForConstrainedDecoder(value);
  }
  return copy;
}

const CITATION_MARKER_RE = /\[\[(?:ref|source):([^\]]*)\]\]/gu;
const DANGLING_CITATION_RE = /\[\[(?:ref|source):[^\]]*$/u;

/**
 * Deterministic local validator for structured report/wiki/proposal prose after LLM decoding:
 * - Rejects blank or 1-character truncated descriptions/summaries (`minNonWhitespaceChars >= 2`).
 * - Rejects dangling/truncated `[[ref:...` or `[[source:...` markers and unknown source IDs.
 */
export function validateStructuredProseOutput(
  payload = {},
  {
    proseFields = ['description', 'summary', 'text', 'title'],
    minNonWhitespaceChars = 2,
    allowedSourceRefs = null,
  } = {},
) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'INVALID_STRUCTURED_PAYLOAD', error: '结构化输出不是有效对象' };
  }
  const allowedSet = allowedSourceRefs
    ? new Set(Array.isArray(allowedSourceRefs) ? allowedSourceRefs : Object.keys(allowedSourceRefs))
    : null;

  for (const field of proseFields) {
    if (!Object.hasOwn(payload, field) || payload[field] == null) continue;
    const raw = String(payload[field]);
    const nonWsCount = [...raw.replace(/\s+/gu, '')].length;
    if (nonWsCount < minNonWhitespaceChars) {
      return {
        ok: false,
        code: 'TRUNCATED_SINGLE_CHAR_PROSE',
        field,
        error: `字段 ${field} 内容过短（少于 ${minNonWhitespaceChars} 个非空字符），疑似受限解码截断`,
      };
    }
    if (DANGLING_CITATION_RE.test(raw)) {
      return {
        ok: false,
        code: 'TRUNCATED_CITATION_MARKER',
        field,
        error: `字段 ${field} 存在截断的引用标记`,
      };
    }
    for (const match of raw.matchAll(CITATION_MARKER_RE)) {
      const refId = match[1].trim();
      if (!refId || !/^[A-Za-z0-9_.:/-]+$/u.test(refId)) {
        return {
          ok: false,
          code: 'MALFORMED_CITATION_REF',
          field,
          refId,
          error: `字段 ${field} 引用标记格式无效: ${refId || '(empty)'}`,
        };
      }
      if (allowedSet && !allowedSet.has(refId)) {
        return {
          ok: false,
          code: 'UNKNOWN_CITATION_REF',
          field,
          refId,
          error: `字段 ${field} 引用了未登记的来源: ${refId}`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Clean-room static Context Gathering & Verification Methodology injected into
 * the cacheable static prefix of Proactive Chief wakes.
 */
export const PERSONAL_CONTEXT_METHOD_GUIDE = [
  '5. 【跨源 Context 串联与易变事实核验法（Personal Context Method）】：',
  '   - 先区分「静态背景」与「易变事实」：日期、排程、金额、截止期、职责归属、构建/审核状态、完成与否均属易变事实；记忆与实体档案（Wiki）中的记录仅作调查线索（Lead），播报前必须去对应权威活源核实。',
  '   - 时间窗定向锚定 `[记录时间戳 → 当前时间]`：拿着旧线索查邮件、日历、工作区或回执时，只核查该记录产生之后的新变化（改期、确认、取消只可能发生在其后）；若无更新记录则原结论有效，若来源暂不可读须明说「未核实」，严禁把查询报错当成业务变化汇报。',
  '   - 双轴拆词检索与逐跳验真：查知识库或工作区时，把「事项议题/指标名（Topic）」与「人物/机构/工作区名（Entity）」拆成两次独立检索（只搜人名/项目名查不出主人对该具体议题的历史约定）；话题词重合不等于同一件事，跨源串联必须按同一主体、业务日与时段逐跳对齐。',
  '   - 发挥本机可逆调查优势：遇到排程变更、指标缺口或工作区阻塞，在只读/本机可逆范围内直接查清上下游依赖与根因差异再向主人汇报结论；凡对外发送或写外部系统一律走待确认卡。',
].join('\n');
