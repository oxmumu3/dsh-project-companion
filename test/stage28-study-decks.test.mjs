import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  compileMarkdownToStudyDeck,
  computeCardContentHash,
  renderStudyDeckPortableHtml,
  scheduleFsrsCard,
  STUDY_DECK_SCHEMA_VERSION,
} from '../src/mobile-bridge/lib/study-decks.mjs';
import { createDotMobileServer, isAllowedRemoteMobileRoute } from '../src/mobile-bridge/lib/server.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Stage 28: FSRS-5 3-grade scheduler produces deterministic intervals and tracks lapses', () => {
  const t0 = new Date('2026-12-08T10:00:00.000Z');
  const s1 = scheduleFsrsCard(null, 'good', t0);
  assert.equal(s1.state, 'review');
  assert.equal(s1.reps, 1);
  assert.equal(s1.lapses, 0);
  assert.ok(s1.stability > 1.0);
  assert.match(s1.intervalLabel, /天后$/);

  const t1 = new Date('2026-12-10T10:00:00.000Z');
  const s2 = scheduleFsrsCard(s1, 'again', t1);
  assert.equal(s2.state, 'relearning');
  assert.equal(s2.reps, 2);
  assert.equal(s2.lapses, 1);
  assert.equal(s2.intervalLabel, '10 分钟后');
});

test('Stage 28: Markdown compiler extracts sections/drills/cards, strips host paths, and renders clean portable HTML', () => {
  const dir = makeTempDir('dot-s28-md-');
  fs.writeFileSync(path.join(dir, '01-mla.md'), [
    '# MLA 注意力压缩',
    '',
    '- **低秩潜向量**：把 K/V 压缩进 512 维潜向量减少 93% 显存，详见 /Users/alice/secret/notes.md。',
    '- **矩阵吸收**：在推理期把上投影矩阵预先合入查询投影。',
    '',
    'Q: 为什么 MLA 推理期不需要反解出完整多头 KV？',
    'A: 因为线性映射满足结合律，上投影矩阵可静态吸收到查询与输出矩阵中。',
  ].join('\n'), 'utf8');

  const deck = compileMarkdownToStudyDeck({
    inputPaths: [dir],
    title: '论文精读示例',
    workspaceTitle: '论文研读',
    preset: 'paper',
  });

  assert.equal(deck.schemaVersion, STUDY_DECK_SCHEMA_VERSION);
  assert.equal(deck.sections.length, 1);
  assert.equal(deck.drills.length, 1);
  assert.ok(deck.cards.length >= 2);
  assert.equal(JSON.stringify(deck).includes('/Users/alice'), false, 'must strip host paths');

  const qCard = deck.cards.find((c) => c.prompt.includes('为什么 MLA'));
  assert.ok(qCard);
  assert.equal(qCard.contentHash, computeCardContentHash(qCard.prompt));

  const html = renderStudyDeckPortableHtml(deck);
  assert.ok(html.includes('<!DOCTYPE html>'));
  assert.ok(html.includes(deck.title));
  assert.equal(/font-mono|monospace/i.test(html), false, 'portable HTML must never include font-mono or monospace');
  assert.equal(html.includes('/Users/alice'), false, 'portable HTML must never leak host paths');
});

test('Stage 28: Remote allowlist, HTTP CRUD, idempotent events, hash-preserving recompile & living-memory blind-spot writeback', async () => {
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/study-decks'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/study-decks'), true);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/study-decks/deck-1'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/study-decks/deck-1/events'), true);
  assert.equal(isAllowedRemoteMobileRoute('POST', '/api/study-decks/deck-1/pin'), true);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/study-decks/deck-1/export-html'), true);
  assert.equal(isAllowedRemoteMobileRoute('GET', '/api/study-decks/..%2fsecret'), false);

  const stateDir = makeTempDir('dot-s28-srv-');
  const dshHome = makeTempDir('dot-s28-dsh-');
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });

  const srv = createDotMobileServer({
    stateDir,
    dshHome,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    modelStep: async () => ({ content: 'ok' }),
  });
  const started = await srv.start({ host: '127.0.0.1' });
  const port = started.port;
  const token = started.config.bearerToken;
  const headers = { Authorization: `Bearer ${token}` };

  try {
    // 1. Publish compiled deck
    const pubRes = await httpRequest(port, 'POST', '/api/study-decks', {
      headers,
      body: {
        deck: {
          id: 'deck-remote-test',
          title: 'HTTP 与系统架构学习本',
          workspaceTitle: '技术研读',
          preset: 'code',
          pinnedToToday: true,
          sections: [
            { id: 's1', title: '缓存前缀稳定性', summary: '静态在前', bullets: ['固定 tools[] 目录'], markdown: '# 缓存前缀\n\n静态在前。' },
          ],
          drills: [
            { id: 'd1', targetSeconds: 60, title: '60s 讲清前缀缓存', beats: [{ label: '结论', text: 'tools 必须在头部保持静态' }] },
          ],
          cards: [
            { id: 'c1', tag: 'KV', prompt: '为什么不能动态增删 tools 数组？', answer: '会破坏从 Token 0 开始的 Prefix KV Cache。', sourceSectionId: 's1' },
          ],
        },
      },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json?.ok, true);
    assert.equal(pubRes.json?.summary?.pinnedToToday, true);

    // 2. Idempotent events + blind spot feedback into living memory
    const evRes1 = await httpRequest(port, 'POST', '/api/study-decks/deck-remote-test/events', {
      headers,
      body: {
        events: [
          { eventId: 'ev-1', type: 'section_toggle', sectionId: 's1', completed: true },
          { eventId: 'ev-2', type: 'card_review', cardId: 'c1', rating: 'again' },
          { eventId: 'ev-3', type: 'card_review', cardId: 'c1', rating: 'again' },
        ],
      },
    });
    assert.equal(evRes1.status, 200);
    assert.equal(evRes1.json?.appliedCount, 3);
    assert.equal(evRes1.json?.blindSpotsRecorded, 1);
    assert.equal(evRes1.json?.summary?.completedSectionCount, 1);
    assert.equal(evRes1.json?.deck?.cards?.[0]?.fsrs?.lapses, 2);

    // Replaying same eventIds is idempotent
    const evRes2 = await httpRequest(port, 'POST', '/api/study-decks/deck-remote-test/events', {
      headers,
      body: {
        events: [
          { eventId: 'ev-2', type: 'card_review', cardId: 'c1', rating: 'again' },
        ],
      },
    });
    assert.equal(evRes2.status, 200);
    assert.equal(evRes2.json?.appliedCount, 0);
    assert.equal(evRes2.json?.skippedDuplicates, 1);

    // Verify blind spot wrote back into living memory (stage4Memory)
    const snapRes = await httpRequest(port, 'GET', '/api/bootstrap', { headers });
    assert.equal(snapRes.status, 200);
    assert.ok(snapRes.json?.snapshot?.studyDecks?.some((d) => d.id === 'deck-remote-test'));
    const memHits = (snapRes.json?.snapshot?.memoryItems || []).filter((m) => String(m.text || '').includes('为什么不能动态增删 tools 数组'));
    assert.ok(memHits.length >= 1, 'blind spot must flow back into living memory');

    // 3. Re-publish updated deck text with same prompt -> contentHash preserves reps=2 & lapses=2
    const recompRes = await httpRequest(port, 'POST', '/api/study-decks', {
      headers,
      body: {
        deck: {
          id: 'deck-remote-test',
          title: 'HTTP 与系统架构学习本 v2',
          sections: [
            { id: 's1', title: '缓存前缀稳定性', summary: '更新摘要', bullets: ['固定 tools[] 目录'], markdown: '# 缓存前缀\n\n更新正文。' },
          ],
          cards: [
            { id: 'c1-renamed', tag: 'KV', prompt: '为什么不能动态增删 tools 数组？', answer: '新版更详细解释。', sourceSectionId: 's1' },
          ],
        },
      },
    });
    assert.equal(recompRes.status, 200);
    assert.equal(recompRes.json?.deck?.cards?.[0]?.fsrs?.lapses, 2, 'contentHash should preserve FSRS lapses across recompile');
    assert.equal(recompRes.json?.deck?.sections?.[0]?.completed, true, 'existing section completed state preserved');

    // 3b. Publish large >300KB deck payload (regression test for real multi-file directories)
    const bigSections = Array.from({ length: 12 }, (_, idx) => ({
      id: `big-${idx + 1}`,
      title: `大型章节 ${idx + 1}`,
      summary: '长文学习测试',
      bullets: ['验证 16MB Study Deck 上传上限'],
      markdown: `# 大型章节 ${idx + 1}\n\n` + '这是一段用于验证 Study Deck 超过 256KB 限制的正文内容。'.repeat(700),
    }));
    const bigRes = await httpRequest(port, 'POST', '/api/study-decks', {
      headers,
      body: {
        deck: {
          id: 'deck-remote-test',
          title: 'HTTP 与系统架构学习本 v2-big',
          sections: bigSections,
          cards: [
            { id: 'c1-renamed', tag: 'KV', prompt: '为什么不能动态增删 tools 数组？', answer: '新版更详细解释。', sourceSectionId: 'big-1' },
          ],
        },
      },
    });
    assert.equal(bigRes.status, 200);
    assert.equal(bigRes.json?.ok, true);

    // 4. Export portable HTML via remote-allowed endpoint with sandbox CSP
    const htmlRes = await httpRequest(port, 'GET', '/api/study-decks/deck-remote-test/export-html', {
      headers: { ...headers, 'cf-ray': 'test-ray-28' },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers['content-security-policy'], 'sandbox allow-scripts allow-forms');
    assert.ok(htmlRes.text.includes('HTTP 与系统架构学习本 v2-big'));

    // 5. Delete cleanup
    const delRes = await httpRequest(port, 'DELETE', '/api/study-decks/deck-remote-test', { headers });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json?.removed, true);
  } finally {
    await srv.stop();
  }
});
