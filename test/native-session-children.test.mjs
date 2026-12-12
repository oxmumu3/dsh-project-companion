import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDshSessionAdapter } from '../src/mobile-bridge/lib/dsh-session-adapter.mjs';

test('native sessions exclude side conversations and subagents from list, detail and handoff', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-session-children-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  const adapter = createDshSessionAdapter({ dshHome: home, getWorkspaces: () => [{ id: 'ws', root: cwd, label: 'Project' }] });
  for (const id of ['main', 'side', 'subagent']) {
    const dir = path.join(home, 'sessions', 'project', id);
    fs.mkdirSync(dir, { recursive: true });
    const header = { type: 'session', version: 4, id, cwd, createdAt: Date.now(), isSeeded: id === 'side',
      ...(id === 'main' ? {} : { origin: id, parentSession: 'main' }) };
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), JSON.stringify(header) + '\n');
  }
  assert.deepEqual(adapter.readAllNativeSessions().map(row => row.id), ['main']);
  assert.equal(adapter.readNativeSessionById('main').id, 'main');
  assert.equal(adapter.resolveSessionWorkspace('main').root, cwd);
  for (const id of ['side', 'subagent']) {
    assert.equal(adapter.readNativeSessionById(id), null);
    assert.equal(adapter.hasNativeSession(id), false);
    assert.equal(adapter.resolveSessionWorkspace(id), null);
    assert.throws(() => adapter.syncNativeSession(id), { code: 'SESSION_NOT_FOUND' });
  }
});
