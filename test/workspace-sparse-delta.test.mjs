import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspaceDeltaReader } from '../src/mobile-bridge/lib/workspace-delta.mjs';

async function changed(t, before, after, { restart = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dot-sparse-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = '.agent/memory/progress.md';
  mkdirSync(join(root, '.agent/memory'), { recursive: true });
  let revision = 0;
  const mount = () =>
    createWorkspaceDeltaReader({
      grants: () => [{ id: 'sample', root, grantedAt: 'one' }],
      paths: [file],
      stamp: () => ({ revision: String(revision), mtime: revision }),
    });
  let reader = mount();
  writeFileSync(join(root, file), before);
  const previousCursor = await reader.readCursor();
  if (restart) reader = mount();
  writeFileSync(join(root, file), after);
  revision++;
  const current = await reader.readCursor({ previousCursor });
  const events = await reader.readDelta({ previousCursor, cursor: current.token });
  assert.equal(events.length, 1);
  assert.ok(!JSON.stringify([previousCursor, current]).includes('变更标记'));
  return events[0].text;
}

const left = '甲组留档，未变动的一行。\n'.repeat(1200);
const right = '乙组留档，未变动的一行。\n'.repeat(1200);
const deadline = '变更标记：预约被退回，须在 10:57 前确认备用入口。\n';
const old = '旧内部申请标识，不可重现。\n';
const doc = (label, middle) => label + '首\n' + left + middle + right + label + '尾\n';

for (const [name, original, replacement] of [
  ['insert', '', deadline],
  ['delete then replace', old + '原进度\n', deadline],
  ['delete only', old, ''],
]) {
  test('sparse ' + name + ' between header and footer updates stays visible among repeated lines', async (t) => {
    const text = await changed(t, doc('旧', original), doc('新', replacement));
    assert.ok(text.includes('新首') && text.includes('新尾'));
    if (replacement) assert.ok(text.includes(deadline.trim()));
    if (original) assert.match(text, /删除原第 1202/);
    assert.doesNotMatch(text, /旧内部申请标识/);
    assert.ok(text.includes('progress.md') && text.includes('补查'));
    assert.ok(text.length < 1000);
  });
}

test('sparse changes with compensating insert and delete do not shift the entire middle', async (t) => {
  const mid = '中段未变化。\n'.repeat(2100);
  const text = await changed(t, doc('旧', mid + old), doc('新', deadline + mid));
  assert.ok(text.includes(deadline.trim()));
  assert.match(text, /删除原第 3302/);
  assert.ok(text.length < 1000);
});

test('a middle update after 8192 total lines stays within the bounded index', async (t) => {
  const span = '已归档。\n'.repeat(4200);
  const text = await changed(t, span + old + span, span + deadline + span);
  assert.ok(text.includes(deadline.trim()));
  assert.ok(text.length < 1000);
});

test('cold start explicitly identifies incomplete evidence and the path to recheck', async (t) => {
  const text = await changed(t, doc('旧', old), doc('新', deadline), { restart: true });
  assert.match(text, /progress\.md/);
  assert.match(text, /补查原文/);
  assert.ok(text.length < 24000);
});

test('a dense rewrite beyond the alignment limit has bounded excerpts and a recheck instruction', async (t) => {
  const before = '旧资料，已归档。\n'.repeat(7000);
  const after = '新资料，待核对。\n'.repeat(7001);
  const text = await changed(t, before, after);
  assert.ok(text.length < 24000);
  assert.match(text, /中间内容未展开.*分页补查原文/);
  assert.doesNotMatch(text, /旧资料/);
});

test('large equal-length edit sets keep isolated additions when the alignment limit is reached', async (t) => {
  const block = (tag) => (tag + '条目\n').repeat(45);
  const text = await changed(
    t,
    block('旧') + left + old + right + block('旧'),
    block('新') + left + deadline + right + block('新'),
  );
  assert.ok(text.includes(deadline.trim()));
  assert.ok(text.length < 2000);
});

test('oversized adjacent lines never push a small change out of the excerpt', async (t) => {
  const span = '资料'.repeat(6500) + '\n';
  const text = await changed(t, span + old + span, span + deadline + span);
  assert.ok(text.includes(deadline.trim()));
  assert.match(text, /补查原文/);
  assert.ok(text.length < 1000);
});

test('sparse changes across a few long lines retain the middle change', async (t) => {
  const span = '记录'.repeat(6500) + '\n';
  const section = (head, body) => [head, span, body, span, head].join('');
  const text = await changed(t, section('旧\n', old), section('新\n', deadline));
  assert.ok(text.includes(deadline.trim()));
  assert.ok(text.length < 1000);
});

test('cold restart finds a middle deadline by coarse hashes with no stored lines', async (t) => {
  const text = await changed(t, doc('同', old), doc('同', deadline), { restart: true });
  assert.ok(text.includes(deadline.trim()));
  assert.ok(text.length < 4000);
  assert.doesNotMatch(text, /旧内部申请标识/);
});

test('a repeated reference brings along the distant unchanged constraint only as context', async (t) => {
  const condition = 'EX349 授权只能由持有人签字。\n';
  const prefix = condition + '其他项目不可用。\n' + left;
  const text = await changed(t, prefix + old, prefix + 'EX349 须在开场前完成。\n');
  assert.ok(text.includes(condition.trim()));
  assert.ok(text.includes('背景'));
  assert.doesNotMatch(text, /其他项目不可用/);
  assert.ok(text.length < 1000);
});
