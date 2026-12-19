import crypto from 'node:crypto';
import { stripForbiddenTerms } from './router-llm.mjs';

const CN_NUMERALS = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
  十一: 11,
  十二: 12,
};

const WEEKDAY_MAP = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

function parseHourToken(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{1,2}$/.test(s)) return Number(s);
  return Object.prototype.hasOwnProperty.call(CN_NUMERALS, s) ? CN_NUMERALS[s] : null;
}

function parseTimeOfDay(text, fallbackTime = '09:00') {
  const s = String(text || '');
  const m = s.match(
    /(早上|早晨|清晨|上午|中午|下午|晚上|傍晚|每早|每晚)?\s*(\d{1,2}|十[一二]?|[一二两三四五六七八九])\s*(?:[:：点时]\s*(\d{1,2}|半)?\s*分?)/
  );
  if (m) {
    const period = m[1] || '';
    let hour = parseHourToken(m[2]);
    let minute = 0;
    if (m[3] === '半') minute = 30;
    else if (m[3] && /^\d{1,2}$/.test(m[3])) minute = Math.min(59, Number(m[3]));
    if (hour !== null && hour >= 0 && hour <= 23) {
      if (/(下午|晚上|傍晚|每晚)/.test(period) && hour >= 1 && hour < 12) {
        hour += 12;
      }
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
  }
  const colonMatch = s.match(/\b(\d{1,2}):(\d{2})\b/);
  if (colonMatch) {
    let hour = Math.min(23, Number(colonMatch[1]));
    const minute = Math.min(59, Number(colonMatch[2]));
    if (/(下午|晚上|傍晚|每晚)/.test(s) && hour >= 1 && hour < 12) {
      hour += 12;
    }
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
  return fallbackTime;
}

// Only a missing zone or an explicit device selection follows the system clock.
// Intl accepts offsets and some ambiguous abbreviations, which are not place names.
export function normalizeRoutineTimeZone(value) {
  if (value == null || value === 'device') return null;
  const zone = typeof value === 'string' ? value.trim() : '';
  if (zone.includes('/') || /^(?:UTC|GMT)$/iu.test(zone)) {
    try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone; }
    catch { /* Report a bad schedule at the input boundary. */ }
  }
  throw new RangeError('例行时区无效，请指定 IANA 时区（如 Asia/Shanghai）或 device 跟随设备');
}

export function formatNextRunLabel(routine, now = new Date()) {
  if (!routine) return '';
  if (routine.active === false) return '已暂停';
  if (routine.triggerKind === 'watch_mail' || routine.triggerKind === 'watch_workspace') {
    return '静默守候中';
  }
  let zone;
  try { zone = normalizeRoutineTimeZone(routine.timeZone); }
  catch { return '时区无效，已暂停执行，请重新指定时区'; }
  const nextTs = Number(routine.nextRunAt);
  if (!Number.isFinite(nextTs) || nextTs <= 0) {
    return routine.timeOfDay ? `待触发 · ${routine.timeOfDay}` : '按计划运行';
  }
  const nextDate = new Date(nextTs);
  if (zone) {
    const parts = readZonedParts(nextDate, zone);
    const today = readZonedParts(now, zone);
    const day = p => Date.UTC(p.year, p.month - 1, p.day);
    const delta = (day(parts) - day(today)) / 86_400_000;
    const label = delta === 0 ? '今日' : delta === 1 ? '明日' : `${parts.month}月${parts.day}日`;
    return `${label} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')} 执行（${zone}）`;
  }
  const clock = `${String(nextDate.getHours()).padStart(2, '0')}:${String(nextDate.getMinutes()).padStart(2, '0')}`;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startNext = new Date(nextDate.getFullYear(), nextDate.getMonth(), nextDate.getDate()).getTime();
  const diffDays = Math.round((startNext - startToday) / 86_400_000);
  if (diffDays === 0) return `今日 ${clock} 执行`;
  if (diffDays === 1) return `明日 ${clock} 执行`;
  return `${nextDate.getMonth() + 1}月${nextDate.getDate()}日 ${clock}`;
}

const WEEKDAY_SHORT_TO_ISO = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function readZonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  const hourNum = Number.parseInt(map.hour, 10);
  return {
    year: Number.parseInt(map.year, 10),
    month: Number.parseInt(map.month, 10),
    day: Number.parseInt(map.day, 10),
    isoWeekday: WEEKDAY_SHORT_TO_ISO[map.weekday] || 1,
    hour: hourNum === 24 ? 0 : hourNum,
    minute: Number.parseInt(map.minute, 10),
    second: Number.parseInt(map.second, 10),
  };
}

function addCalendarDays({ year, month, day }, deltaDays) {
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  };
}

/**
 * Resolves a local wall-clock `(year, month, day, hour, minute)` in an explicit IANA
 * `timeZone` to a UTC epoch timestamp, preserving wall-clock hours cleanly across DST
 * fall-back and clamping nonexistent spring-forward gap times to the first valid instant after the gap.
 */
export function resolveZonedWallTimeMs({ year, month, day, hour, minute, timeZone }) {
  const targetWallUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetWallUtc;
  for (let i = 0; i < 4; i += 1) {
    const actual = readZonedParts(new Date(guess), timeZone);
    const actualWallUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
    const diff = targetWallUtc - actualWallUtc;
    if (diff === 0) return guess;
    guess += diff;
  }
  // If the target wall time fell inside a spring-forward DST gap (e.g. 02:30 -> 03:30),
  // ensure we land at or after the target wall time on that same local day.
  const finalParts = readZonedParts(new Date(guess), timeZone);
  const finalWallUtc = Date.UTC(finalParts.year, finalParts.month - 1, finalParts.day, finalParts.hour, finalParts.minute, 0, 0);
  if (finalWallUtc < targetWallUtc) {
    return guess + (targetWallUtc - finalWallUtc);
  }
  return guess;
}

export function computeNextRunAt(routine, now = new Date(), { timeZone = null } = {}) {
  if (!routine || routine.triggerKind === 'watch_mail' || routine.triggerKind === 'watch_workspace') {
    return null;
  }
  const [hhStr, mmStr] = String(routine.timeOfDay || '09:00').split(':');
  const hour = Number.parseInt(hhStr, 10);
  const hh = Number.isNaN(hour) ? 9 : Math.min(23, Math.max(0, hour));
  const mm = Math.min(59, Math.max(0, Number(mmStr) || 0));
  const tz = normalizeRoutineTimeZone(timeZone ?? routine.timeZone);
  if (tz) {
    const nowParts = readZonedParts(now, tz);
    if (routine.triggerKind === 'weekly') {
      const targetIsoDay = Number(routine.weekday) || 5;
      let deltaDays = (targetIsoDay - nowParts.isoWeekday + 7) % 7;
      let targetDate = addCalendarDays(nowParts, deltaDays);
      let candidateMs = resolveZonedWallTimeMs({ ...targetDate, hour: hh, minute: mm, timeZone: tz });
      if (candidateMs <= now.getTime() + 30_000) {
        targetDate = addCalendarDays(nowParts, deltaDays + 7);
        candidateMs = resolveZonedWallTimeMs({ ...targetDate, hour: hh, minute: mm, timeZone: tz });
      }
      return candidateMs;
    }
    let targetDate = { year: nowParts.year, month: nowParts.month, day: nowParts.day };
    let candidateMs = resolveZonedWallTimeMs({ ...targetDate, hour: hh, minute: mm, timeZone: tz });
    if (candidateMs <= now.getTime() + 30_000) {
      targetDate = addCalendarDays(nowParts, 1);
      candidateMs = resolveZonedWallTimeMs({ ...targetDate, hour: hh, minute: mm, timeZone: tz });
    }
    return candidateMs;
  }

  if (routine.triggerKind === 'weekly') {
    const targetIsoDay = Number(routine.weekday) || 5; // Default Friday
    const currentJsDay = now.getDay(); // 0 Sun .. 6 Sat
    const currentIsoDay = currentJsDay === 0 ? 7 : currentJsDay;
    let deltaDays = (targetIsoDay - currentIsoDay + 7) % 7;
    let candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + deltaDays, hh, mm, 0, 0);
    if (candidate.getTime() <= now.getTime() + 30_000) {
      deltaDays += 7;
      candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + deltaDays, hh, mm, 0, 0);
    }
    return candidate.getTime();
  }

  // Daily (construct freshly from Y/M/(D+1) to preserve local wall-clock across DST & month boundaries)
  let candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  if (candidate.getTime() <= now.getTime() + 30_000) {
    candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hh, mm, 0, 0);
  }
  return candidate.getTime();
}

export function refreshRoutineRuntimeFields(routine, now = new Date()) {
  if (routine.triggerKind === 'daily' || routine.triggerKind === 'weekly') {
    try { normalizeRoutineTimeZone(routine.timeZone); }
    catch { return { ...routine, nextRunAt: null, retrySlotAt: null, nextRunLabel: formatNextRunLabel(routine, now) }; }
  }
  const nextRunAt =
    routine.triggerKind === 'daily' || routine.triggerKind === 'weekly'
      ? Number.isFinite(Number(routine.nextRunAt)) && Number(routine.nextRunAt) > now.getTime()
        ? Number(routine.nextRunAt)
        : computeNextRunAt(routine, now)
      : null;
  const enriched = {
    ...routine,
    nextRunAt,
  };
  return {
    ...enriched,
    nextRunLabel: formatNextRunLabel(enriched, now),
  };
}

export function parseRoutineFromNaturalLanguage(rawText, now = new Date()) {
  const text = stripForbiddenTerms(String(rawText || '')).trim();
  if (!text || text.length < 4) return null;

  const isWeekly = /(每周|每星期|每个星期|礼拜|星期[一二三四五六日天].{0,8}(帮我|给我|扫|发|整理|推|汇))/i.test(text) &&
    /(每|固定|定期|常态)/.test(text);
  const isDaily = /(每天|每日|每早|每晚|每个工作日|以后每天|以后每早|以后每晚)/.test(text);
  const isWatch =
    /(一直盯着|帮我盯着|帮我守着|守候|一旦.{0,22}(回信|回复|邮件|跑完|完成|有更新|出结果)|收到.{0,12}(回信|回复).{0,10}(通知|叫我|推我|发我))/.test(
      text
    );

  if (!isDaily && !isWeekly && !isWatch) {
    return null;
  }

  let triggerKind = 'daily';
  let scheduleLabel = '';
  let timeOfDay = null;
  let weekday = null;
  let watchQuery = null;

  if (isWeekly) {
    triggerKind = 'weekly';
    const wdMatch = text.match(/(?:每周|星期|礼拜)([一二三四五六日天])/);
    const wdChar = wdMatch ? wdMatch[1] : '五';
    weekday = WEEKDAY_MAP[wdChar] || 5;
    timeOfDay = parseTimeOfDay(text, '16:30');
    scheduleLabel = `每周${wdChar} ${timeOfDay}`;
  } else if (isDaily) {
    triggerKind = 'daily';
    const defaultTime = /(晚上|每晚|睡前|夜里)/.test(text) ? '20:30' : '09:00';
    timeOfDay = parseTimeOfDay(text, defaultTime);
    scheduleLabel = `每天 ${timeOfDay}`;
  } else {
    const isMailWatch = /(邮件|回信|回复|邮箱|gmail)/i.test(text);
    triggerKind = isMailWatch ? 'watch_mail' : 'watch_workspace';
    scheduleLabel = isMailWatch ? '守候邮件回音' : '守候工位进展';
    watchQuery = text
      .replace(/^(以后|帮我|请)?(盯着|盯一下|守着|守候|一旦)/, '')
      .replace(/(通知我|叫我|推我|发我微信|发给我).*$/, '')
      .trim()
      .slice(0, 32);
  }

  const cleanedAction = text
    .replace(/^(以后|麻烦|请)?/, '')
    .replace(/(每天|每日|每早|每晚|每周[一二三四五六日天]|每个工作日)\s*/g, '')
    .replace(/(早上|早晨|清晨|上午|中午|下午|晚上|傍晚)?\s*(\d{1,2}|十[一二]?|[一二两三四五六七八九])\s*[:：点时]\s*(\d{1,2}|半)?\s*分?/g, '')
    .replace(/^[，,、。\s]+/, '')
    .trim();

  const shortTitle =
    (cleanedAction || text)
      .replace(/^(帮我|给我|替我)/, '')
      .slice(0, 22)
      .trim() || '自定义动态例行';

  const base = {
    id: `rtn-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    title: shortTitle,
    triggerKind,
    scheduleLabel,
    timeOfDay,
    weekday,
    watchQuery: watchQuery || null,
    instruction: text,
    notifyWeChat: false,
    active: true,
    scratch: '',
    skipIfScratchEmpty: false,
    deliveryRevision: 0,
    lastRunAt: null,
    lastCheckedAt: now.toISOString(),
    lastResultSummary: null,
    nextRunAt: null,
    createdAt: now.toISOString(),
  };

  return refreshRoutineRuntimeFields(base, now);
}

export function createDefaultRoutines(now = new Date()) {
  const defaults = [
    {
      id: 'rtn-morning-digest',
      title: '晨间多工位进展与日程速览',
      triggerKind: 'daily',
      scheduleLabel: '每天 09:00',
      timeOfDay: '09:00',
      weekday: null,
      watchQuery: null,
      instruction: '汇总昨晚至清晨电脑各工位进展与今日重点日程，浓缩为三条可直接拍板的晨间简报',
      notifyWeChat: false,
      active: true,
      lastRunAt: null,
      lastCheckedAt: now.toISOString(),
      lastResultSummary: null,
      nextRunAt: null,
      createdAt: now.toISOString(),
    },
    {
      id: 'rtn-weekly-review',
      title: '周五下午周度复盘初稿预备',
      triggerKind: 'weekly',
      scheduleLabel: '每周五 16:30',
      timeOfDay: '16:30',
      weekday: 5,
      watchQuery: null,
      instruction: '整理本周已办妥事项与本地工程进展，自动备好周度复盘提纲草稿',
      notifyWeChat: false,
      active: false,
      lastRunAt: null,
      lastCheckedAt: now.toISOString(),
      lastResultSummary: null,
      nextRunAt: null,
      createdAt: now.toISOString(),
    },
  ];
  return defaults.map((r) => refreshRoutineRuntimeFields(r, now));
}

export function buildRoutineWidget(routine, titleOverride = null) {
  return {
    id: `wdg-rtn-${routine.id}`,
    kind: 'routine_card',
    title: titleOverride || routine.title,
    subtitle: routine.lastResultSummary || routine.instruction,
    routineId: routine.id,
    scheduleLabel: routine.scheduleLabel,
    nextRunLabel: routine.nextRunLabel || formatNextRunLabel(routine),
    active: Boolean(routine.active),
  };
}
