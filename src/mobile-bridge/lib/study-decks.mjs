import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureSecureDir } from './config.mjs';
import { publishPrivateFile, readOptional } from './dsh-storage.mjs';
import { stripForbiddenMarkdown, stripForbiddenTerms } from './router-llm.mjs';

export const STUDY_DECK_SCHEMA_VERSION = 'dot.study_deck.v1';
export const MAX_STUDY_DECKS = 40;
export const MAX_SECTIONS_PER_DECK = 60;
export const MAX_CARDS_PER_DECK = 240;
export const MAX_DRILLS_PER_DECK = 60;
export const MAX_APPLIED_EVENT_IDS = 500;

export const STUDY_DECK_PRESETS = Object.freeze({
  general: {
    id: 'general',
    label: '通用知识',
    summary: '结构化速览、要点抽考与无损原文阅读',
    defaultOralSec: 90,
  },
  paper: {
    id: 'paper',
    label: '论文精读',
    summary: '拆解核心假设、方法架构、实验证据与局限边界',
    defaultOralSec: 90,
  },
  interview: {
    id: 'interview',
    label: '面试口述',
    summary: '结论先行骨架、90 秒掐表表达与高频追问闪卡',
    defaultOralSec: 90,
  },
  language: {
    id: 'language',
    label: '外语输出',
    summary: '场景句型替换、地道表达抽考与 60 秒脱稿复述',
    defaultOralSec: 60,
  },
  exam: {
    id: 'exam',
    label: '考证法规',
    summary: '高频条款阈值、易混判例对照与间隔重复记忆',
    defaultOralSec: 60,
  },
  code: {
    id: 'code',
    label: '源码拆解',
    summary: '模块调用链、状态边界与关键设计取舍',
    defaultOralSec: 90,
  },
});

const FSRS_W = Object.freeze([
  0.40255, 1.18385, 3.173, 15.69105,
  7.1949, 0.5345, 1.4604, 0.0046,
  1.54575, 0.1192, 1.01925, 1.9395,
  0.11, 0.29605, 2.2698, 0.2315,
  2.9898, 0.51655, 0.6621,
]);
const FSRS_S_MIN = 0.01;
const FSRS_F = 19.0 / 81.0;
const FSRS_C = -0.5;
const FSRS_DEFAULT_RETENTION = 0.9;
const MS_PER_DAY = 86_400_000;

function cleanStr(raw, fallback = '', maxLen = 200) {
  const cleaned = stripForbiddenTerms(String(raw ?? ''))
    .replace(/\/Users\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\/home\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\s+/gu, ' ')
    .trim();
  const out = cleaned || fallback;
  return out.length > maxLen ? `${out.slice(0, maxLen).trim()}…` : out;
}

function cleanMd(raw) {
  return stripForbiddenMarkdown(String(raw ?? ''))
    .replace(/\/Users\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/\/home\/[^\s，。；、)"'`]+/g, '本地工作台')
    .replace(/[A-Za-z]:\\[^\s，。；、)"'`]+/g, '本地工作台')
    .trim();
}

export function sanitizeDeckId(raw) {
  const base = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return base || `deck-${crypto.randomUUID().slice(0, 8)}`;
}

export function computeCardContentHash(prompt) {
  const normalized = String(prompt ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ');
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function fsrsInitialStability(grade) {
  return Math.max(FSRS_S_MIN, FSRS_W[grade - 1] ?? FSRS_W[2]);
}

function fsrsInitialDifficulty(grade) {
  const raw = FSRS_W[4] - Math.exp(FSRS_W[5] * (grade - 1)) + 1;
  return clamp(raw, 1.0, 10.0);
}

function fsrsRetrievability(elapsedDays, stability) {
  if (!(stability > 0)) return 0;
  return Math.pow(1 + FSRS_F * (Math.max(0, elapsedDays) / stability), FSRS_C);
}

function fsrsNextIntervalDays(stability, desiredRetention = FSRS_DEFAULT_RETENTION) {
  const raw = (stability / FSRS_F) * (Math.pow(desiredRetention, 1 / FSRS_C) - 1);
  return Math.max(1, Math.round(raw));
}

function fsrsNextDifficulty(d, grade) {
  const delta = -FSRS_W[6] * (grade - 3);
  const nextD = d + delta * ((10 - d) / 9);
  const d0Easy = fsrsInitialDifficulty(4);
  const meanReverted = FSRS_W[7] * d0Easy + (1 - FSRS_W[7]) * nextD;
  return clamp(meanReverted, 1.0, 10.0);
}

function fsrsSuccessStability(d, s, r, grade) {
  const tD = 11 - d;
  const tS = Math.pow(Math.max(s, FSRS_S_MIN), -FSRS_W[9]);
  const tR = Math.exp(FSRS_W[10] * (1 - r)) - 1;
  const hardPenalty = grade === 2 ? FSRS_W[15] : 1.0;
  const easyBonus = grade === 4 ? FSRS_W[16] : 1.0;
  const next = s * (Math.exp(FSRS_W[8]) * tD * tS * tR * hardPenalty * easyBonus + 1);
  return clamp(next, FSRS_S_MIN, 36_500);
}

function fsrsFailStability(d, s, r) {
  const dF = Math.pow(d, -FSRS_W[12]);
  const sF = Math.pow(Math.max(s, FSRS_S_MIN) + 1, FSRS_W[13]) - 1;
  const rF = Math.exp(FSRS_W[14] * (1 - r));
  const next = FSRS_W[11] * dF * sF * rF;
  return clamp(Math.min(next, s), FSRS_S_MIN, 36_500);
}

export function defaultFsrsState(now = new Date()) {
  const iso = (now instanceof Date ? now : new Date(now)).toISOString();
  return {
    state: 'new',
    stability: 0,
    difficulty: 5.0,
    reps: 0,
    lapses: 0,
    dueAt: iso,
    lastReviewAt: null,
  };
}

export function formatFsrsDueLabel(fsrs, now = new Date()) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  if (!fsrs || fsrs.state === 'new' || Number(fsrs.reps || 0) === 0) {
    return '新卡 · 待学';
  }
  const dueMs = Date.parse(fsrs.dueAt || '');
  if (!Number.isFinite(dueMs) || dueMs <= nowMs) {
    return '今日到期';
  }
  const diffMin = Math.round((dueMs - nowMs) / 60_000);
  if (diffMin < 90) {
    return `${Math.max(1, diffMin)} 分钟后`;
  }
  const diffDays = Math.max(1, Math.round((dueMs - nowMs) / MS_PER_DAY));
  return `${diffDays} 天后`;
}

/**
 * Clean-room 3-grade FSRS-5 scheduler (`again` | `hard` | `good`).
 */
export function scheduleFsrsCard(prevState, rating, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const prev = prevState && typeof prevState === 'object' ? prevState : defaultFsrsState(nowDate);
  const normalizedRating = String(rating || '').trim().toLowerCase();
  const grade = normalizedRating === 'again' || normalizedRating === 'forgot' ? 1
    : normalizedRating === 'hard' ? 2
      : 3;

  const reps = Math.max(0, Math.trunc(Number(prev.reps) || 0)) + 1;
  let lapses = Math.max(0, Math.trunc(Number(prev.lapses) || 0));
  const isNew = prev.state === 'new' || reps === 1;

  let stability;
  let difficulty;
  if (isNew) {
    stability = fsrsInitialStability(grade);
    difficulty = fsrsInitialDifficulty(grade);
  } else {
    const prevLastMs = Date.parse(prev.lastReviewAt || '');
    const elapsedDays = Number.isFinite(prevLastMs) ? Math.max(0, (nowMs - prevLastMs) / MS_PER_DAY) : 1;
    const prevS = Math.max(FSRS_S_MIN, Number(prev.stability) || fsrsInitialStability(2));
    const prevD = clamp(Number(prev.difficulty) || 5.0, 1.0, 10.0);
    const retrievability = fsrsRetrievability(elapsedDays, prevS);
    difficulty = fsrsNextDifficulty(prevD, grade);
    stability = grade === 1
      ? fsrsFailStability(prevD, prevS, retrievability)
      : fsrsSuccessStability(prevD, prevS, retrievability, grade);
  }

  let nextState;
  let dueMs;
  let intervalLabel;
  if (grade === 1) {
    lapses += 1;
    nextState = isNew ? 'learning' : 'relearning';
    dueMs = nowMs + 10 * 60_000;
    intervalLabel = '10 分钟后';
  } else {
    nextState = 'review';
    const intervalDays = grade === 2
      ? Math.max(1, Math.min(fsrsNextIntervalDays(stability), 2))
      : Math.max(2, fsrsNextIntervalDays(stability));
    dueMs = nowMs + intervalDays * MS_PER_DAY;
    intervalLabel = `${intervalDays} 天后`;
  }

  return {
    state: nextState,
    stability: Number(stability.toFixed(2)),
    difficulty: Number(difficulty.toFixed(2)),
    reps,
    lapses,
    dueAt: new Date(dueMs).toISOString(),
    lastReviewAt: nowDate.toISOString(),
    intervalLabel,
  };
}

function sanitizeFsrs(raw, now = new Date()) {
  const base = defaultFsrsState(now);
  if (!raw || typeof raw !== 'object') return base;
  const state = ['new', 'learning', 'review', 'relearning'].includes(raw.state) ? raw.state : base.state;
  const dueParsed = Date.parse(raw.dueAt || '');
  const lastParsed = Date.parse(raw.lastReviewAt || '');
  return {
    state,
    stability: Number.isFinite(Number(raw.stability)) ? clamp(Number(raw.stability), 0, 36_500) : 0,
    difficulty: Number.isFinite(Number(raw.difficulty)) ? clamp(Number(raw.difficulty), 1, 10) : 5.0,
    reps: Math.max(0, Math.trunc(Number(raw.reps) || 0)),
    lapses: Math.max(0, Math.trunc(Number(raw.lapses) || 0)),
    dueAt: Number.isFinite(dueParsed) ? new Date(dueParsed).toISOString() : base.dueAt,
    lastReviewAt: Number.isFinite(lastParsed) ? new Date(lastParsed).toISOString() : null,
  };
}

export function sanitizeStudyDeck(raw, now = new Date()) {
  if (!raw || typeof raw !== 'object') throw new Error('学习本数据格式无效');
  const rawBlob = JSON.stringify(raw);
  if (/google_isolated/i.test(rawBlob)) {
    throw new Error('受保护隔离数据源不得编入公开学习本');
  }
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const id = sanitizeDeckId(raw.id || raw.deckId || raw.title);
  const preset = STUDY_DECK_PRESETS[raw.preset] ? raw.preset : 'general';
  const title = cleanStr(raw.title, '未命名随身学习本', 80);
  const subtitle = cleanStr(raw.subtitle, STUDY_DECK_PRESETS[preset].summary, 140);
  const workspaceTitle = cleanStr(raw.workspaceTitle, '个人学习', 48);
  const sourceSummary = cleanStr(raw.sourceSummary, '本地工作区文稿', 96);

  const sections = [];
  for (let i = 0; i < (Array.isArray(raw.sections) ? raw.sections.length : 0) && sections.length < MAX_SECTIONS_PER_DECK; i += 1) {
    const s = raw.sections[i];
    if (!s || typeof s !== 'object') continue;
    const md = cleanMd(s.markdown || s.body || '');
    const bullets = (Array.isArray(s.bullets) ? s.bullets : [])
      .map((b) => cleanStr(b, '', 220))
      .filter(Boolean)
      .slice(0, 8);
    const sTitle = cleanStr(s.title, `章节 ${sections.length + 1}`, 100);
    if (!md && bullets.length === 0) continue;
    const summary = cleanStr(s.summary, bullets[0] || md.slice(0, 90), 160);
    sections.push({
      id: sanitizeDeckId(s.id || `sec-${i + 1}`),
      tier: cleanStr(s.tier, '核心脉络', 48),
      badge: cleanStr(s.badge, `第 ${sections.length + 1} 节`, 28),
      priority: ['p0', 'p1', 'p2'].includes(s.priority) ? s.priority : 'p1',
      title: sTitle,
      summary,
      bullets,
      markdown: md || bullets.map((b) => `- ${b}`).join('\n'),
      wordCount: Number.isFinite(Number(s.wordCount)) && Number(s.wordCount) > 0
        ? Math.trunc(Number(s.wordCount))
        : (md || bullets.join(' ')).length,
      completed: s.completed === true,
    });
  }

  const drills = [];
  for (let i = 0; i < (Array.isArray(raw.drills) ? raw.drills.length : 0) && drills.length < MAX_DRILLS_PER_DECK; i += 1) {
    const d = raw.drills[i];
    if (!d || typeof d !== 'object') continue;
    const beats = (Array.isArray(d.beats) ? d.beats : [])
      .filter((b) => b && typeof b === 'object')
      .slice(0, 6)
      .map((b, idx) => ({
        label: cleanStr(b.label, `第 ${idx + 1} 拍`, 24),
        text: cleanStr(b.text, '', 360),
      }))
      .filter((b) => b.text);
    if (beats.length === 0) continue;
    drills.push({
      id: sanitizeDeckId(d.id || `drill-${i + 1}`),
      category: cleanStr(d.category, '口述输出', 32),
      targetSeconds: clamp(Math.trunc(Number(d.targetSeconds) || STUDY_DECK_PRESETS[preset].defaultOralSec), 30, 600),
      tag: cleanStr(d.tag, '结构表达', 32),
      title: cleanStr(d.title, `口述练习 ${drills.length + 1}`, 100),
      beats,
      pitfallNote: cleanStr(d.pitfallNote, '', 200),
      sourceSectionId: d.sourceSectionId ? sanitizeDeckId(d.sourceSectionId) : (sections[0]?.id || null),
      practiceCount: Math.max(0, Math.trunc(Number(d.practiceCount) || 0)),
      lastPracticedAt: Number.isFinite(Date.parse(d.lastPracticedAt || '')) ? new Date(d.lastPracticedAt).toISOString() : null,
    });
  }

  const cards = [];
  for (let i = 0; i < (Array.isArray(raw.cards) ? raw.cards.length : 0) && cards.length < MAX_CARDS_PER_DECK; i += 1) {
    const c = raw.cards[i];
    if (!c || typeof c !== 'object') continue;
    const prompt = cleanStr(c.prompt || c.q, '', 320);
    const answer = cleanStr(c.answer || c.a, '', 640);
    if (!prompt || !answer) continue;
    const contentHash = typeof c.contentHash === 'string' && /^[a-f0-9]{16}$/i.test(c.contentHash)
      ? c.contentHash.toLowerCase()
      : computeCardContentHash(prompt);
    cards.push({
      id: sanitizeDeckId(c.id || `card-${contentHash.slice(0, 10)}`),
      contentHash,
      category: cleanStr(c.category, '要点抽考', 32),
      tag: cleanStr(c.tag, '抽考卡', 28),
      prompt,
      answer,
      sourceSectionId: c.sourceSectionId ? sanitizeDeckId(c.sourceSectionId) : (sections[0]?.id || null),
      blindSpot: c.blindSpot === true,
      blindSpotNote: cleanStr(c.blindSpotNote, '', 180),
      fsrs: sanitizeFsrs(c.fsrs, now),
    });
  }

  const appliedEventIds = Array.isArray(raw.appliedEventIds)
    ? raw.appliedEventIds.map((x) => String(x || '').trim()).filter(Boolean).slice(-MAX_APPLIED_EVENT_IDS)
    : [];

  return {
    schemaVersion: STUDY_DECK_SCHEMA_VERSION,
    id,
    title,
    subtitle,
    workspaceTitle,
    preset,
    pinnedToToday: raw.pinnedToToday === true,
    sourceSummary,
    createdAt: Number.isFinite(Date.parse(raw.createdAt || '')) ? new Date(raw.createdAt).toISOString() : nowIso,
    updatedAt: Number.isFinite(Date.parse(raw.updatedAt || '')) ? new Date(raw.updatedAt).toISOString() : nowIso,
    sections,
    drills,
    cards,
    appliedEventIds,
  };
}

export function summarizeStudyDeck(deck, now = new Date()) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const sections = Array.isArray(deck.sections) ? deck.sections : [];
  const cards = Array.isArray(deck.cards) ? deck.cards : [];
  const drills = Array.isArray(deck.drills) ? deck.drills : [];
  const dueCardCount = cards.filter((c) => {
    const dueMs = Date.parse(c.fsrs?.dueAt || '');
    return c.fsrs?.state === 'new' || !Number.isFinite(dueMs) || dueMs <= nowMs;
  }).length;
  const completedSectionCount = sections.filter((s) => s.completed === true).length;
  const blindSpotCount = cards.filter((c) => c.blindSpot === true).length;
  return {
    schemaVersion: deck.schemaVersion || STUDY_DECK_SCHEMA_VERSION,
    id: deck.id,
    title: deck.title,
    subtitle: deck.subtitle,
    workspaceTitle: deck.workspaceTitle,
    preset: deck.preset,
    pinnedToToday: deck.pinnedToToday === true,
    sourceSummary: deck.sourceSummary,
    sectionCount: sections.length,
    completedSectionCount,
    drillCount: drills.length,
    cardCount: cards.length,
    dueCardCount,
    blindSpotCount,
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
  };
}

function collectMarkdownFiles(inputPaths) {
  const list = Array.isArray(inputPaths) ? inputPaths : [inputPaths];
  const files = [];
  const seen = new Set();

  function walk(target) {
    if (!target || files.length >= 40) return;
    const resolved = path.resolve(String(target));
    const st = readOptional(() => fs.statSync(resolved));
    if (!st) return;
    if (st.isFile()) {
      if (/\.(md|markdown|txt)$/i.test(resolved) && !seen.has(resolved)) {
        seen.add(resolved);
        files.push(resolved);
      }
      return;
    }
    if (st.isDirectory()) {
      const entries = readOptional(() => fs.readdirSync(resolved, { withFileTypes: true })) || [];
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'dist' || ent.name === 'build') continue;
        if (ent.isSymbolicLink()) continue;
        walk(path.join(resolved, ent.name));
        if (files.length >= 40) break;
      }
    }
  }

  for (const p of list) walk(p);
  return files;
}

function extractBulletsFromMarkdown(md, max = 5) {
  const bullets = [];
  const lines = String(md || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^[-*]\s+/.test(line)) {
      const txt = cleanStr(line.replace(/^[-*]\s+/, '').replace(/\*\*/g, ''), '', 180);
      if (txt.length >= 8) bullets.push(txt);
    } else if (/^\d+\.\s+/.test(line)) {
      const txt = cleanStr(line.replace(/^\d+\.\s+/, '').replace(/\*\*/g, ''), '', 180);
      if (txt.length >= 8) bullets.push(txt);
    }
    if (bullets.length >= max) break;
  }
  if (bullets.length === 0) {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('|')) continue;
      const txt = cleanStr(line.replace(/\*\*/g, ''), '', 180);
      if (txt.length >= 12) bullets.push(txt);
      if (bullets.length >= 3) break;
    }
  }
  return bullets;
}

function extractCardsFromMarkdown(md, sectionId, sectionTitle, tag) {
  const cards = [];
  const lines = String(md || '').split(/\r?\n/);

  // 1) Explicit Q:/A: or 问：/答： pairs
  for (let i = 0; i < lines.length; i += 1) {
    const qMatch = /^(?:Q:|问[:：])\s*(.+)$/i.exec(lines[i].trim());
    if (!qMatch) continue;
    let answer = '';
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j += 1) {
      const aMatch = /^(?:A:|答[:：])\s*(.+)$/i.exec(lines[j].trim());
      if (aMatch) {
        answer = aMatch[1].trim();
        break;
      }
    }
    if (answer) {
      cards.push({ prompt: qMatch[1].trim(), answer, sourceSectionId: sectionId, tag });
    }
  }

  // 2) Question headings (## ...? / ### ...？)
  for (let i = 0; i < lines.length; i += 1) {
    const hMatch = /^#{2,4}\s+(.+[？?])$/.exec(lines[i].trim());
    if (!hMatch) continue;
    const bodyLines = [];
    for (let j = i + 1; j < lines.length && bodyLines.length < 4; j += 1) {
      const next = lines[j].trim();
      if (next.startsWith('#')) break;
      if (next && !next.startsWith('```')) bodyLines.push(next.replace(/^[-*]\s+/, '').replace(/\*\*/g, ''));
    }
    const ans = cleanStr(bodyLines.join(' '), '', 420);
    if (ans.length >= 10) {
      cards.push({ prompt: hMatch[1].trim(), answer: ans, sourceSectionId: sectionId, tag });
    }
  }

  // 3) Bold term bullets (`- **Term**：Explanation`)
  for (const rawLine of lines) {
    const bMatch = /^[-*]\s+\*\*([^*]{3,50})\*\*\s*[:：—-]\s*(.{10,260})$/.exec(rawLine.trim());
    if (bMatch && cards.length < 6) {
      cards.push({
        prompt: `在「${cleanStr(sectionTitle, '本节', 28)}」中，「${bMatch[1].trim()}」的核心机制或关键结论是什么？`,
        answer: bMatch[2].trim(),
        sourceSectionId: sectionId,
        tag,
      });
    }
  }

  return cards;
}

/**
 * Deterministically compiles local Markdown files/directories or raw documents into a `.dotdeck.json` study deck.
 */
export function compileMarkdownToStudyDeck({
  inputPaths = [],
  documents = [],
  title = '',
  subtitle = '',
  workspaceTitle = '知识学习',
  preset = 'general',
  deckId = null,
  pinnedToToday = false,
  now = new Date(),
} = {}) {
  const safePreset = STUDY_DECK_PRESETS[preset] ? preset : 'general';
  const presetInfo = STUDY_DECK_PRESETS[safePreset];
  const docs = [];

  for (const doc of Array.isArray(documents) ? documents : []) {
    if (!doc || typeof doc !== 'object') continue;
    const md = cleanMd(doc.markdown || '');
    if (!md) continue;
    if (/google_isolated/i.test(md)) continue;
    docs.push({
      fileName: cleanStr(doc.sourceName || doc.title || '文档', '文档', 60),
      title: cleanStr(doc.title, '', 90),
      markdown: md,
    });
  }

  const fileList = collectMarkdownFiles(inputPaths);
  for (const filePath of fileList) {
    const raw = readOptional(() => fs.readFileSync(filePath, 'utf8'));
    if (!raw || !raw.trim()) continue;
    if (/google_isolated/i.test(raw)) continue;
    const md = cleanMd(raw);
    if (!md) continue;
    const baseName = path.basename(filePath, path.extname(filePath));
    const firstH1 = /^#\s+(.+)$/m.exec(md)?.[1]?.trim();
    docs.push({
      fileName: cleanStr(path.basename(filePath), 'notes.md', 60),
      title: cleanStr(firstH1 || baseName, baseName, 90),
      markdown: md,
    });
  }

  if (docs.length === 0) {
    throw new Error('未找到可编译的 Markdown 学习文档');
  }

  const sections = [];
  const drills = [];
  const cards = [];
  const seenCardHashes = new Set();

  docs.forEach((doc, idx) => {
    const secId = sanitizeDeckId(`sec-${idx + 1}-${doc.fileName.replace(/\.[^.]+$/, '')}`);
    const bullets = extractBulletsFromMarkdown(doc.markdown, 5);
    const tier = idx < Math.ceil(docs.length / 2) ? '第一梯队 · 核心精学' : '第二梯队 · 拓展巩固';
    const estMin = Math.max(3, Math.min(25, Math.ceil(doc.markdown.length / 320)));
    sections.push({
      id: secId,
      tier,
      badge: `${presetInfo.label} · ${estMin}m`,
      priority: idx < 3 ? 'p0' : 'p1',
      title: doc.title,
      summary: bullets[0] || cleanStr(doc.markdown, '', 140),
      bullets,
      markdown: doc.markdown,
      wordCount: doc.markdown.length,
      completed: false,
    });

    if (bullets.length > 0 && drills.length < 18) {
      const beatLabels = ['15s 结论', '45s 骨架', '30s 边界'];
      const beats = bullets.slice(0, 3).map((b, bIdx) => ({
        label: beatLabels[bIdx] || `要点 ${bIdx + 1}`,
        text: b,
      }));
      drills.push({
        id: sanitizeDeckId(`drill-${idx + 1}`),
        category: presetInfo.label,
        targetSeconds: presetInfo.defaultOralSec,
        tag: `${presetInfo.label} · ${presetInfo.defaultOralSec}s`,
        title: `脱稿讲清：${doc.title}`,
        beats,
        pitfallNote: '避坑：先给一句话结论，再展开 2–3 条事实支撑，避免背景铺垫过长。',
        sourceSectionId: secId,
        practiceCount: 0,
        lastPracticedAt: null,
      });
    }

    const extracted = extractCardsFromMarkdown(doc.markdown, secId, doc.title, presetInfo.label);
    if (extracted.length === 0 && bullets.length > 0) {
      extracted.push({
        prompt: `「${doc.title}」最核心的结论与关键要点是什么？`,
        answer: bullets.slice(0, 3).join('；'),
        sourceSectionId: secId,
        tag: presetInfo.label,
      });
    }
    for (const c of extracted) {
      const h = computeCardContentHash(c.prompt);
      if (seenCardHashes.has(h)) continue;
      seenCardHashes.add(h);
      cards.push({
        id: `card-${h.slice(0, 10)}`,
        contentHash: h,
        category: presetInfo.label,
        tag: c.tag,
        prompt: c.prompt,
        answer: c.answer,
        sourceSectionId: c.sourceSectionId,
        blindSpot: false,
        blindSpotNote: '',
        fsrs: defaultFsrsState(now),
      });
    }
  });

  const resolvedTitle = cleanStr(
    title || (docs.length === 1 ? docs[0].title : `${workspaceTitle} · 随身学习本`),
    '随身学习本',
    80,
  );
  const resolvedId = sanitizeDeckId(deckId || `${safePreset}-${resolvedTitle}`);

  return sanitizeStudyDeck({
    schemaVersion: STUDY_DECK_SCHEMA_VERSION,
    id: resolvedId,
    title: resolvedTitle,
    subtitle: cleanStr(subtitle, `${presetInfo.label} · ${sections.length} 节 · ${cards.length} 卡`, 140),
    workspaceTitle,
    preset: safePreset,
    pinnedToToday: pinnedToToday === true,
    sourceSummary: `桌面编译 · ${docs.length} 份文稿`,
    sections,
    drills,
    cards,
  }, now);
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Exports a single-file Xuan-paper portable HTML study deck (zero external assets, zero font-mono, zero emoji).
 */
export function renderStudyDeckPortableHtml(rawDeck) {
  const deck = sanitizeStudyDeck(rawDeck);
  const safeData = JSON.stringify({
    id: deck.id,
    title: deck.title,
    subtitle: deck.subtitle,
    workspaceTitle: deck.workspaceTitle,
    sections: deck.sections,
    drills: deck.drills,
    cards: deck.cards,
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="xuan">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>${escapeHtml(deck.title)} · 随身学习本</title>
<style>
  :root {
    --bg: #F6F4EF; --surface: #FFFFFF; --card: #FFFCF6; --subtle: rgba(25,25,23,0.045);
    --ink: #191917; --ink2: #4A4740; --ink3: #7C776D; --border: rgba(25,25,23,0.10);
    --done: #288054; --wait: #D4820A; --danger: #C43C2E; --proactive: #5C438C;
    --serif: "Songti SC", "STSong", Georgia, serif;
    --sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
  }
  [data-theme="night"] {
    --bg: #141413; --surface: #1D1C1A; --card: #24221F; --subtle: rgba(240,237,230,0.06);
    --ink: #F0EDE6; --ink2: #B9B3A7; --ink3: #857F74; --border: rgba(240,237,230,0.12);
    --done: #47A876; --wait: #E89D32; --danger: #E86B5E; --proactive: #D1C4E9;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: var(--sans); font-size: 15px; line-height: 1.65; }
  button, input { font-family: var(--sans); color: inherit; background: none; border: none; padding: 0; }
  button { cursor: pointer; }
  .tnum { font-variant-numeric: tabular-nums; }
  .serif { font-family: var(--serif); font-weight: 400; }
  .topbar { position: sticky; top: 0; z-index: 20; background: var(--bg); border-bottom: 1px solid var(--border); padding: 12px 16px; }
  .wrap { max-width: 720px; margin: 0 auto; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .pill { padding: 5px 11px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); font-size: 12px; }
  .seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin-top: 10px; background: var(--subtle); padding: 3px; border-radius: 11px; }
  .seg button { padding: 6px; border-radius: 8px; font-size: 13px; color: var(--ink3); }
  .seg button.active { background: var(--surface); color: var(--ink); font-weight: 500; }
  .main { max-width: 720px; margin: 0 auto; padding: 14px 16px 40px; display: flex; flex-direction: column; gap: 10px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 13px 14px; }
  .search { width: 100%; padding: 8px 12px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); font-size: 13px; outline: none; }
  .fc-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 10px; }
</style>
</head>
<body>
<header class="topbar">
  <div class="wrap">
    <div class="row">
      <div>
        <div style="font-size:11.5px;color:var(--ink3);">${escapeHtml(deck.workspaceTitle)} · 离线便携版</div>
        <div class="serif" style="font-size:19px;">${escapeHtml(deck.title)}</div>
      </div>
      <button class="pill" id="themeBtn">深夜书房</button>
    </div>
    <div style="margin-top:8px;"><input class="search" id="searchInput" type="search" placeholder="检索章节要点与闪卡…" /></div>
    <div class="seg" id="tabs">
      <button class="active" data-tab="outline">速览骨架</button>
      <button data-tab="oral">掐表口述</button>
      <button data-tab="cards">闪卡抽考</button>
    </div>
  </div>
</header>
<main class="main" id="root"></main>
<script>
(() => {
  const DATA = ${safeData};
  const STORE_KEY = 'dot-study-portable-' + DATA.id;
  let store = { done: {}, known: {}, theme: 'xuan' };
  try { store = { ...store, ...JSON.parse(localStorage.getItem(STORE_KEY) || '{}') }; } catch {}
  const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch {} };
  let tab = 'outline', query = '', cardIdx = 0, revealed = false, timerSec = 90, timerTotal = 90, timerH = null;

  const esc = (s) => String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  document.documentElement.setAttribute('data-theme', store.theme || 'xuan');
  document.getElementById('themeBtn').onclick = () => {
    store.theme = store.theme === 'xuan' ? 'night' : 'xuan';
    document.documentElement.setAttribute('data-theme', store.theme);
    document.getElementById('themeBtn').textContent = store.theme === 'xuan' ? '深夜书房' : '宣纸日间';
    save();
  };
  document.getElementById('searchInput').oninput = (e) => { query = e.target.value.trim().toLowerCase(); render(); };
  document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => {
    tab = b.dataset.tab;
    document.querySelectorAll('#tabs button').forEach(x => x.classList.toggle('active', x === b));
    render();
  });

  function render() {
    const root = document.getElementById('root');
    const match = (t) => !query || String(t || '').toLowerCase().includes(query);
    if (tab === 'outline') {
      const secs = DATA.sections.filter(s => match(s.title + ' ' + s.summary + ' ' + s.markdown));
      root.innerHTML = secs.map(s => {
        const ck = !!store.done[s.id];
        return '<div class="card">'
          + '<div class="row"><span style="font-size:11.5px;color:var(--ink3);">' + esc(s.badge) + '</span>'
          + '<button class="pill" data-ck="' + esc(s.id) + '">' + (ck ? '已消化' : '标为已学') + '</button></div>'
          + '<div class="serif" style="font-size:16.5px;margin:4px 0;' + (ck ? 'color:var(--ink3);' : '') + '">' + esc(s.title) + '</div>'
          + '<ul style="margin:6px 0;padding-left:18px;color:var(--ink2);font-size:13.5px;">'
          + s.bullets.map(b => '<li>' + esc(b) + '</li>').join('')
          + '</ul>'
          + '<details style="font-size:13px;color:var(--ink2);"><summary style="cursor:pointer;color:var(--proactive);">展开全文（' + s.wordCount + ' 字）</summary>'
          + '<div style="white-space:pre-wrap;margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">' + esc(s.markdown) + '</div></details>'
          + '</div>';
      }).join('') || '<div class="card">未命中相关章节</div>';
      root.querySelectorAll('[data-ck]').forEach(b => b.onclick = () => {
        store.done[b.dataset.ck] = !store.done[b.dataset.ck]; save(); render();
      });
    } else if (tab === 'oral') {
      const fmt = (n) => String(Math.floor(n/60)).padStart(2,'0') + ':' + String(n%60).padStart(2,'0');
      const drills = DATA.drills.filter(d => match(d.title + ' ' + d.beats.map(x => x.text).join(' ')));
      root.innerHTML = '<div class="card"><div class="row"><strong class="tnum" id="tVal" style="font-size:24px;">' + fmt(timerSec) + '</strong>'
        + '<div class="row"><button class="pill" data-p="60">60s</button><button class="pill" data-p="90">90s</button><button class="pill" data-p="120">120s</button>'
        + '<button class="pill" id="tStart">' + (timerH ? '暂停' : '开始') + '</button><button class="pill" id="tReset">归零</button></div></div></div>'
        + drills.map(d => '<div class="card"><div class="serif" style="font-size:16px;">' + esc(d.title) + '</div>'
        + d.beats.map(b => '<p style="margin:6px 0;font-size:13.5px;color:var(--ink2);"><strong>[' + esc(b.label) + ']</strong> ' + esc(b.text) + '</p>').join('')
        + (d.pitfallNote ? '<div style="font-size:12px;color:var(--wait);">' + esc(d.pitfallNote) + '</div>' : '')
        + '</div>').join('');
      root.querySelectorAll('[data-p]').forEach(b => b.onclick = () => { clearInterval(timerH); timerH = null; timerTotal = Number(b.dataset.p); timerSec = timerTotal; render(); });
      document.getElementById('tReset').onclick = () => { clearInterval(timerH); timerH = null; timerSec = timerTotal; render(); };
      document.getElementById('tStart').onclick = () => {
        if (timerH) { clearInterval(timerH); timerH = null; render(); return; }
        if (timerSec <= 0) timerSec = timerTotal;
        timerH = setInterval(() => { timerSec = Math.max(0, timerSec - 1); const el = document.getElementById('tVal'); if (el) el.textContent = fmt(timerSec); if (timerSec === 0) { clearInterval(timerH); timerH = null; } }, 1000);
        render();
      };
    } else {
      const list = DATA.cards.filter(c => match(c.prompt + ' ' + c.answer));
      if (!list.length) { root.innerHTML = '<div class="card">未命中闪卡</div>'; return; }
      const c = list[cardIdx % list.length];
      root.innerHTML = '<div class="card">'
        + '<div class="row" style="font-size:12px;color:var(--ink3);"><span>' + esc(c.tag) + '</span><span class="tnum">' + ((cardIdx % list.length) + 1) + ' / ' + list.length + '</span></div>'
        + '<div class="serif" style="font-size:17px;margin:10px 0;">' + esc(c.prompt) + '</div>'
        + (!revealed ? '<button class="pill" id="revBtn" style="width:100%;padding:9px;">翻看答案</button>'
          : '<div style="border-top:1px solid var(--border);padding-top:10px;font-size:13.5px;color:var(--ink2);">' + esc(c.answer)
            + '<div class="fc-grid"><button class="pill" data-g="again">忘了</button><button class="pill" data-g="hard">模糊</button><button class="pill" data-g="good">记牢</button></div></div>')
        + '<div class="row" style="margin-top:10px;font-size:12px;color:var(--ink3);"><span>状态：' + esc(store.known[c.id] || '待抽考') + '</span><button class="pill" id="nextBtn">下一题</button></div>'
        + '</div>';
      const rev = document.getElementById('revBtn');
      if (rev) rev.onclick = () => { revealed = true; render(); };
      document.getElementById('nextBtn').onclick = () => { cardIdx += 1; revealed = false; render(); };
      root.querySelectorAll('[data-g]').forEach(b => b.onclick = () => {
        store.known[c.id] = b.dataset.g === 'good' ? '已记牢' : (b.dataset.g === 'hard' ? '待巩固' : '需重练');
        save(); cardIdx += 1; revealed = false; render();
      });
    }
  }
  render();
})();
</script>
</body>
</html>`;
}

export function createStudyDecksStore({
  stateDir,
  getPinnedMicroCardCount = () => 0,
  maxPinnedToToday = 2,
  onBlindSpot = null,
} = {}) {
  if (!stateDir) throw new Error('stateDir is required');
  const decksDir = path.join(stateDir, 'study-decks');
  ensureSecureDir(decksDir);
  const indexPath = path.join(decksDir, 'index.json');

  function deckFilePath(id) {
    const safeId = sanitizeDeckId(id);
    if (!/^[a-z0-9_-]{1,64}$/.test(safeId)) {
      throw new Error('学习本标识非法');
    }
    return path.join(decksDir, `${safeId}.dotdeck.json`);
  }

  function loadIndexIds() {
    const parsed = readOptional(() => JSON.parse(fs.readFileSync(indexPath, 'utf8')));
    if (!parsed || !Array.isArray(parsed.deckIds)) return [];
    return parsed.deckIds.map((x) => sanitizeDeckId(x)).filter(Boolean);
  }

  function readDeck(id) {
    const fp = deckFilePath(id);
    const lstat = readOptional(() => fs.lstatSync(fp));
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const raw = readOptional(() => JSON.parse(fs.readFileSync(fp, 'utf8')));
    if (!raw || typeof raw !== 'object') return null;
    return sanitizeStudyDeck(raw);
  }

  function saveIndexIds(ids) {
    const unique = [...new Set(ids.map((x) => sanitizeDeckId(x)).filter(Boolean))].slice(0, MAX_STUDY_DECKS);
    publishPrivateFile(stateDir, indexPath, JSON.stringify({ schemaVersion: 1, deckIds: unique }, null, 2));
    return unique;
  }

  function writeDeck(deck) {
    const clean = sanitizeStudyDeck(deck);
    const fp = deckFilePath(clean.id);
    publishPrivateFile(stateDir, fp, JSON.stringify(clean, null, 2));
    const ids = loadIndexIds().filter((id) => id !== clean.id);
    ids.unshift(clean.id);
    saveIndexIds(ids);
    return clean;
  }

  function countPinnedDecks(excludeId = null) {
    let count = 0;
    for (const id of loadIndexIds()) {
      if (excludeId && id === excludeId) continue;
      const d = readDeck(id);
      if (d?.pinnedToToday) count += 1;
    }
    return count;
  }

  function listDecks() {
    const out = [];
    for (const id of loadIndexIds()) {
      const d = readDeck(id);
      if (d) out.push(d);
    }
    out.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    return out;
  }

  function listSummaries(now = new Date()) {
    return listDecks().map((d) => summarizeStudyDeck(d, now));
  }

  function getDeck(id) {
    return readDeck(id);
  }

  function upsertDeck(rawDeck, { now = new Date() } = {}) {
    const incoming = sanitizeStudyDeck(rawDeck, now);
    const existing = readDeck(incoming.id);
    const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

    if (existing) {
      const existingSecMap = new Map(existing.sections.map((s) => [s.id, s]));
      const existingById = new Map(existing.cards.map((c) => [c.id, c]));
      const existingByHash = new Map(existing.cards.map((c) => [c.contentHash, c]));
      const existingDrillMap = new Map(existing.drills.map((d) => [d.id, d]));

      for (const sec of incoming.sections) {
        const prev = existingSecMap.get(sec.id);
        if (prev && prev.completed && !sec.completed) {
          sec.completed = true;
        }
      }
      for (const drill of incoming.drills) {
        const prev = existingDrillMap.get(drill.id);
        if (prev && prev.practiceCount > drill.practiceCount) {
          drill.practiceCount = prev.practiceCount;
          drill.lastPracticedAt = prev.lastPracticedAt;
        }
      }
      for (const card of incoming.cards) {
        const prev = existingById.get(card.id) || existingByHash.get(card.contentHash);
        if (prev) {
          if ((prev.fsrs?.reps || 0) >= (card.fsrs?.reps || 0)) {
            card.fsrs = prev.fsrs;
          }
          if (prev.blindSpot && !card.blindSpot) {
            card.blindSpot = true;
            card.blindSpotNote = card.blindSpotNote || prev.blindSpotNote;
          }
        }
      }
      incoming.createdAt = existing.createdAt;
      if (rawDeck.pinnedToToday === undefined) {
        incoming.pinnedToToday = existing.pinnedToToday;
      }
      incoming.appliedEventIds = existing.appliedEventIds;
    }

    if (incoming.pinnedToToday) {
      const totalPinned = Number(getPinnedMicroCardCount() || 0) + countPinnedDecks(incoming.id);
      if (totalPinned >= maxPinnedToToday) {
        incoming.pinnedToToday = false;
      }
    }
    incoming.updatedAt = nowIso;
    return writeDeck(incoming);
  }

  function setPinned(id, pinned, { now = new Date() } = {}) {
    const deck = readDeck(id);
    if (!deck) throw new Error('未找到该学习本');
    const target = Boolean(pinned);
    if (target) {
      const totalPinned = Number(getPinnedMicroCardCount() || 0) + countPinnedDecks(deck.id);
      if (totalPinned >= maxPinnedToToday) {
        throw new Error(`今日焦点最多置顶 ${maxPinnedToToday} 张卡片（微卡片与学习本共享配额）`);
      }
    }
    deck.pinnedToToday = target;
    deck.updatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
    return writeDeck(deck);
  }

  function removeDeck(id) {
    const safeId = sanitizeDeckId(id);
    const fp = deckFilePath(safeId);
    const existed = fs.existsSync(fp);
    try { fs.rmSync(fp, { force: true }); } catch {}
    const ids = loadIndexIds().filter((item) => item !== safeId);
    saveIndexIds(ids);
    return { ok: existed, removed: existed, id: safeId };
  }

  function applyEvents(deckId, events = [], { now = new Date() } = {}) {
    const deck = readDeck(deckId);
    if (!deck) throw new Error('未找到该学习本');
    const seen = new Set(deck.appliedEventIds || []);
    let appliedCount = 0;
    let skippedDuplicates = 0;
    let blindSpotsRecorded = 0;
    const blindSpotPayloads = [];

    for (const ev of Array.isArray(events) ? events : []) {
      if (!ev || typeof ev !== 'object') continue;
      const eventId = String(ev.eventId || ev.id || '').trim();
      if (eventId && seen.has(eventId)) {
        skippedDuplicates += 1;
        continue;
      }
      const evNow = Number.isFinite(Date.parse(ev.timestamp || ev.createdAt || ''))
        ? new Date(ev.timestamp || ev.createdAt)
        : (now instanceof Date ? now : new Date(now));
      const type = String(ev.type || '').trim();

      if (type === 'section_toggle') {
        const sec = deck.sections.find((s) => s.id === sanitizeDeckId(ev.sectionId || ev.targetId));
        if (sec) {
          sec.completed = ev.completed !== undefined ? Boolean(ev.completed) : !sec.completed;
          appliedCount += 1;
        }
      } else if (type === 'oral_done') {
        const drill = deck.drills.find((d) => d.id === sanitizeDeckId(ev.drillId || ev.targetId));
        if (drill) {
          drill.practiceCount += 1;
          drill.lastPracticedAt = evNow.toISOString();
          appliedCount += 1;
        }
      } else if (type === 'card_review') {
        const targetId = sanitizeDeckId(ev.cardId || ev.targetId);
        const card = deck.cards.find((c) => c.id === targetId || c.contentHash === String(ev.contentHash || '').toLowerCase());
        if (card) {
          const prevLapses = Number(card.fsrs?.lapses || 0);
          const scheduled = scheduleFsrsCard(card.fsrs, ev.rating || 'good', evNow);
          const { intervalLabel: _omit, ...persistedFsrs } = scheduled;
          card.fsrs = persistedFsrs;
          appliedCount += 1;
          if (scheduled.lapses >= 2 && scheduled.lapses > prevLapses && !card.blindSpot) {
            card.blindSpot = true;
            card.blindSpotNote = cleanStr(ev.note, '连续遗忘触发自动盲区回流', 160);
            blindSpotsRecorded += 1;
            blindSpotPayloads.push({ deck, card, note: card.blindSpotNote, reason: 'repeated_lapses' });
          }
        }
      } else if (type === 'blind_spot') {
        const targetId = sanitizeDeckId(ev.cardId || ev.targetId);
        const card = deck.cards.find((c) => c.id === targetId || c.contentHash === String(ev.contentHash || '').toLowerCase());
        if (card) {
          const note = cleanStr(ev.note, '主动标记复习盲区', 160);
          if (!card.blindSpot || (note && card.blindSpotNote !== note)) {
            card.blindSpot = true;
            card.blindSpotNote = note;
            blindSpotsRecorded += 1;
            blindSpotPayloads.push({ deck, card, note, reason: 'manual_mark' });
          }
          appliedCount += 1;
        }
      }

      if (eventId) {
        seen.add(eventId);
        deck.appliedEventIds.push(eventId);
      }
    }

    if (deck.appliedEventIds.length > MAX_APPLIED_EVENT_IDS) {
      deck.appliedEventIds = deck.appliedEventIds.slice(-MAX_APPLIED_EVENT_IDS);
    }
    if (appliedCount > 0) {
      deck.updatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
      writeDeck(deck);
    }

    if (typeof onBlindSpot === 'function') {
      for (const payload of blindSpotPayloads) {
        try { onBlindSpot(payload); } catch {}
      }
    }

    return {
      ok: true,
      deck,
      summary: summarizeStudyDeck(deck, now),
      appliedCount,
      skippedDuplicates,
      blindSpotsRecorded,
    };
  }

  return {
    listDecks,
    listSummaries,
    getDeck,
    upsertDeck,
    setPinned,
    removeDeck,
    applyEvents,
  };
}
