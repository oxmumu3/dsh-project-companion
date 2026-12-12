import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';

function inbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-inbox-identity-'));
  const stateDir = path.join(root, 'state');
  const store = new DotBridgeStore({ stateDir, dshHome: path.join(root, 'isolated') });
  t.after(() => {
    store.stopWatchingDsh();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function file(name, bytes) {
    const filePath = path.join(root, name);
    fs.writeFileSync(filePath, bytes);
    return { filePath };
  }
  const push = (...files) => store.pushInboxDelivery({ title: '预览', text: '请查看附件', files });
  const saved = path.join(stateDir, 'attachments');
  return { file, push, store, saved };
}

test('same title, caption, filename and size do not hide an updated preview', async (t) => {
  const { file, push, store, saved } = inbox(t);
  const first = await push(file('preview.html', '<p>A</p>'));
  const second = await push(file('preview.html', '<p>B</p>'));
  assert.notEqual(second.messageId, first.messageId);
  for (const [receipt, body] of [[first, '<p>A</p>'], [second, '<p>B</p>']]) {
    const msg = store.state.messages.find(m => m.id === receipt.messageId);
    assert.deepEqual(receipt.attachments, msg.attachments);
    assert.equal(fs.readFileSync(path.join(saved, msg.attachments[0].fileName), 'utf8'), body);
    assert.doesNotMatch(JSON.stringify([receipt, msg]), /sha256|[a-f0-9]{64}/i);
  }
});

test('an exact inbox retry returns the original attachment URLs and leaves no orphan files', async (t) => {
  const { file, push, store, saved } = inbox(t);
  const source = file('preview.html', '<p>stable</p>');
  const first = await push(source);
  const prior = fs.readdirSync(saved).sort();
  let changes = 0;
  store.on('dirty', () => changes++);
  const retry = await push(source);
  assert.equal(retry.messageId, first.messageId);
  assert.deepEqual(retry.attachments, first.attachments);
  assert.equal(changes, 0);
  assert.deepEqual(fs.readdirSync(saved).sort(), prior);
  assert.equal(fs.readFileSync(path.join(saved, first.attachments[0].fileName), 'utf8'), '<p>stable</p>');
});

test('a reordered or changed gallery is a new delivery even with identical visible names', async (t) => {
  const { file, push } = inbox(t);
  const image = (name, bytes) => ({ ...file(name, bytes), displayName: 'preview.png' });
  const a = image('a.png', 'image-a');
  const b = image('b.png', 'image-b');
  const first = await push(a, b);
  const second = await push(b, a);
  const third = await push(b, image('a.png', 'image-c'));
  assert.equal(new Set([first.messageId, second.messageId, third.messageId]).size, 3);
});

test('a retry recovers a missing stored attachment instead of returning a broken URL', async (t) => {
  const { file, push, saved } = inbox(t);
  const source = file('preview.html', '<p>still available</p>');
  const first = await push(source);
  fs.unlinkSync(path.join(saved, first.attachments[0].fileName));
  const retry = await push(source);
  assert.notEqual(first.messageId, retry.messageId);
  assert.ok(fs.existsSync(path.join(saved, retry.attachments[0].fileName)));
});

test('recent text and explicit run IDs still deduplicate', async (t) => {
  const { store, push } = inbox(t);
  const text = await push();
  assert.equal((await push()).messageId, text.messageId);
  const send = body => store.deliverProactiveOutreach({ runId: 'one', text: body, strongPush: false });
  const first = await send('a');
  const retry = await send('b');
  assert.equal(retry.reason, 'duplicate_visible_in_run');
  assert.equal(retry.messageId, first.messageId);
});

test('a restart preserves retry identity, and final bytes of a multi-chunk file matter', async (t) => {
  const { file, push, store, saved } = inbox(t);
  const prefix = 'a'.repeat(65536);
  const source = file('long.html', prefix + 'A');
  const first = await push(source);
  store.stopWatchingDsh();
  const reopened = new DotBridgeStore({ stateDir: store.stateDir, dshHome: store.dshHome });
  t.after(() => reopened.stopWatchingDsh());
  const send = bytes => reopened.pushInboxDelivery({
    title: '预览', text: '请查看附件', files: [file('long.html', prefix + bytes)],
  });
  const retry = await send('A');
  assert.equal(first.messageId, retry.messageId);
  assert.deepEqual(first.attachments, retry.attachments);
  const update = await send('B');
  assert.notEqual(first.messageId, update.messageId);
  assert.equal(fs.readdirSync(saved).length, 4);
});

test('legacy attachments compare by actual bytes and keep their original URLs', async (t) => {
  const { file, push, store, saved } = inbox(t);
  const source = file('preview.html', '<p>preview</p>');
  const old = await push(source);
  const filename = old.attachments[0].fileName;
  const metaPath = path.join(saved, filename + '.meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  assert.equal(meta.sha256, undefined);
  const next = await push(source);
  assert.equal(old.messageId, next.messageId);
  assert.ok(store.resolveAttachmentStream(filename));
  assert.equal(store.resolveAttachmentStream(next.attachments[0].fileName).sha256, undefined);
  const replay = await store.deliverProactiveOutreach({
    title: '预览', text: '请查看附件', attachments: old.attachments, strongPush: false,
  });
  assert.equal(replay.messageId, old.messageId);
  assert.ok(store.resolveAttachmentStream(filename));
});

test('large imports yield to the event loop and keep retries in order', async (t) => {
  const { file, push, saved, store } = inbox(t);
  const input = file('large.html', Buffer.alloc(4 * 1024 * 1024, 65));
  const progress = new Promise(resolve => setImmediate(() => {
    const names = fs.readdirSync(saved);
    resolve(names.filter(name => name.startsWith('.tmp-')).length);
  }));
  const first = push(input);
  const retry = push(input);
  const next = push(file('next.html', '<p>next</p>'));
  const [a, b, c] = await Promise.all([first, retry, next]);
  assert.equal(await progress, 1);
  assert.ok(a.ok && b.ok && c.ok);
  assert.equal(a.messageId, b.messageId);
  assert.deepEqual(store.state.messages.slice(-2).map(m => m.id), [a.messageId, c.messageId]);
  assert.equal(fs.readdirSync(saved).length, 4);
});

test('mid-copy source changes abort cleanly without blocking the next file', async (t) => {
  const { file, push, saved } = inbox(t);
  const input = file('writing.html', Buffer.alloc(3 * 1024 * 1024, 66));
  setImmediate(() => fs.appendFileSync(input.filePath, 'changed'));
  const [bad, good] = await Promise.all([push(input), push(file('done.html', 'ready'))]);
  assert.equal(bad.ok, false);
  assert.ok(good.ok);
  assert.equal(fs.readdirSync(saved).length, 2);
  assert.equal(fs.readFileSync(path.join(saved, good.attachments[0].fileName), 'utf8'), 'ready');
});

test('equal-size files differing only at the tail remain distinct during concurrent sends', async (t) => {
  const { file, push, store, saved } = inbox(t);
  const prefix = 'a'.repeat(1024 * 1024);
  const a = { ...file('A.html', prefix + 'A'), displayName: 'test.html' };
  const b = { ...file('B.html', prefix + 'B'), displayName: 'test.html' };
  const [first, second, retry] = await Promise.all([push(a), push(b), push(b)]);
  assert.ok(first.ok && second.ok && retry.ok);
  assert.notEqual(first.messageId, second.messageId);
  assert.equal(second.messageId, retry.messageId);
  assert.deepEqual(second.attachments, retry.attachments);
  assert.equal(fs.readdirSync(saved).length, 4);
  assert.equal(store.state.messages.at(-1).id, second.messageId);
});

test('text is delivered without waiting for the large file queue', async (t) => {
  const { file, push, store } = inbox(t);
  const big = push(file('big.html', Buffer.alloc(4 * 1024 * 1024, 67)));
  const text = await push();
  assert.equal(store.state.messages.at(-1).id, text.messageId);
  assert.equal(store.state.messages.at(-1).attachments, undefined);
  assert.equal((await big).messageId, store.state.messages.at(-1).id);
});

test('missing first gallery item during comparison of later items prevents a stale receipt', async (t) => {
  const { file, push, saved } = inbox(t);
  const a = file('a.html', 'first');
  const b = file('b.html', Buffer.alloc(4 * 1024 * 1024, 66));
  const old = await push(a, b);
  const pending = push(a, b);
  for (let i = 0; i < 20 && fs.readdirSync(saved).length < 8; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  // Both new copies and their sidecars exist. Let comparison of the second one begin.
  assert.equal(fs.readdirSync(saved).length, 8);
  await new Promise(resolve => setImmediate(resolve));
  fs.unlinkSync(path.join(saved, old.attachments[0].fileName));
  const next = await pending;
  assert.ok(next.ok);
  assert.notEqual(next.messageId, old.messageId);
  for (const item of next.attachments) assert.ok(fs.statSync(path.join(saved, item.fileName)).size > 0);
});
