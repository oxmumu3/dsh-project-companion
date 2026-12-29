import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryBrief, mergeBriefs, peerProjectLabels, projectBriefs, projectWindow } from '../src/mobile-bridge/lib/project-briefs.mjs';

test('Busy projects do not evict the only record of another project from a 120-item mirror', () => {
  const rows = Array.from({ length: 180 }, (_, id) => ({ id, project: id === 173 ? 'Quiet' : 'Busy' }));
  const saved = projectWindow(rows, 120, item => item.project);
  assert.equal(saved.length, 120);
  assert.equal(saved.at(-1).id, 173);
  assert.deepEqual(saved.slice(0, 119), rows.slice(0, 119));
});

test('Two computers and two grants can share a title without inheriting each other’s progress', () => {
  const first = { label: '工作电脑', cachedSnapshot: {
    workspaces: [{ title: 'App', id: 'first' }, { title: 'App', id: 'second' }],
    dossiers: [
      { workspaceTitle: 'App', workspaceId: 'first', title: '甲的进度' },
      { workspaceTitle: 'App', workspaceId: 'second', title: '乙的进度' },
      { workspaceTitle: 'App', title: '旧版无归属' },
    ],
  } };
  const second = { label: '工作电脑', cachedSnapshot: { workspaces: [{ title: 'App', id: 'third' }] } };
  const label = peerProjectLabels([first, second], [{ title: 'App' }]);
  const briefs = projectBriefs(first.cachedSnapshot, (title, id) => label(first, title, id));
  const names = ['App', label(first, 'App', 'first'), label(first, 'App', 'second'), label(second, 'App', 'third'), label(first, 'App')];
  assert.equal(new Set(names).size, 5);
  assert.equal(label(first, 'Unrelated'), 'Unrelated');
  assert.match(names[4], /归属待核对/);
  const streams = mergeBriefs(names.map(workspaceTitle => ({ workspaceTitle, summary: '', openItems: [] })), briefs);
  assert.deepEqual(streams.map(s => s.summary), ['', '会话 · 甲的进度', '会话 · 乙的进度', '', '']);
});

test('Mirrors separate missing facts from useful progress and preserve newer local evidence', () => {
  const briefs = projectBriefs({
    workspaces: [{ title: '空白' }, { title: 'App' }],
    dossiers: [
      { workspaceTitle: 'App', title: '完成初稿', updatedAt: '2026-12-20' },
      { workspaceTitle: 'App', title: '保密', privacyScope: 'google_isolated' },
      { workspaceTitle: 'App', title: '过期', archived: true },
    ],
    handoffs: [{ workspace: 'App', title: '待复核', ts: '2026-12-22', nextSteps: ['检查原稿'] }],
    portableContext: { entityWikiPages: [{ title: 'App', type: 'project', decisions: [{ text: '保留排版' }], facts: [{ text: '已撤回', retracted: true }] }] },
  });
  assert.equal(briefs[0].hasDetail, false);
  assert.equal(briefs[1].summary, '交接 · 待复核');
  assert.equal(briefs[1].decision, '保留排版');
  assert.doesNotMatch(JSON.stringify(briefs), /过期|保密|已撤回/);
  const [stream] = mergeBriefs([{ workspaceTitle: 'App', summary: '已交付', updatedAt: '2026-12-25', openItems: [] }], briefs);
  assert.equal(stream.summary, '已交付');
  assert.deepEqual(stream.openItems, ['检查原稿']);
});

test('Library hints only include public local titles, excluding bodies and isolated attachments', () => {
  const clean = { title: '产品说明', primaryAttachment: { id: 'a' }, summary: '正文不可见' };
  const items = [clean, { ...clean, title: '保密', versions: [{ attachment: { id: 'b' } }] },
    { ...clean, title: 'password=do-not-export' }];
  const store = { getStandbyLibraryTitles: () => items.filter(i => !i.versions).map(i => i.title) };
  assert.match(libraryBrief(store), /产品说明/);
  assert.doesNotMatch(libraryBrief(store), /保密|正文不可见|do-not-export/);
  items.length = 0;
  assert.equal(libraryBrief(store), '');
});
