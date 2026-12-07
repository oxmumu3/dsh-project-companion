import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';

const id = 'session-prebake-undo';
const trigger = { source: 'workspace', workspace: 'Example', tokenCost: 0 };

function fixture(t, { native = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dot-prebake-undo-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'bridge');
  const dshHome = path.join(root, 'dsh');
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  const open = () => new DotBridgeStore({ stateDir, dshHome });
  const session = { id, origin: 'proactive_prebake', title: 'Review notes', prebakeTrigger: trigger };
  if (!native) {
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ dossiers: [session] }));
    return { store: open(), open };
  }
  const store = open();
  store.sessionAdapter.save(session);
  const name = 'project_companion_proactive';
  const file = path.join(dshHome, 'storages', name + '.json');
  const profile = {
    id: 'profile', version: 1, watermarks: {}, seen: {}, liveInsight: null, insightPattern: '',
    insightUrgent: false, feedback: [], budgetDay: '', pushed: 0, prepared: 1,
    prebakes: { [id]: { origin: session.origin, hidden: false, patternKey: 'review', prebakeTrigger: trigger } },
  };
  fs.writeFileSync(file, JSON.stringify({ unit: { name, version: 1 }, global: null, tables: { state: { profile } } }));
  const shared = () => JSON.parse(fs.readFileSync(file, 'utf8')).tables.state.profile;
  const metaFile = path.join(dshHome, 'sessions', '_no-cwd', id, 'dot-v10.json');
  const nativeOrigin = () => JSON.parse(fs.readFileSync(metaFile, 'utf8')).origin;
  return { store, open, shared, nativeOrigin };
}

test('adoption persists a single-use undo across reopen and restores the shared pre-bake', async t => {
  const { store, open, shared, nativeOrigin } = fixture(t);
  const original = shared();
  const result = await store.actOnDossier({ dossierId: id, action: 'adopt_prebake' });
  assert.equal(result.dossier.origin, 'adopted_prebake');
  assert.equal(nativeOrigin(), 'adopted_prebake');
  assert.equal(shared().prebakes[id].origin, 'adopted_prebake');
  assert.equal(result.undoMessage, '已采纳');
  assert.ok(result.undoToken);
  const reopened = open();
  const restored = reopened.undoAction({ undoToken: result.undoToken });
  assert.equal(restored.ok, true);
  assert.equal(restored.snapshot.dossiers.find(item => item.id === id)?.origin, 'proactive_prebake');
  assert.deepEqual(shared(), original);
  assert.equal(nativeOrigin(), 'proactive_prebake');
  assert.equal(open().undoAction({ undoToken: result.undoToken }).ok, false);
});

test('archiving a session supersedes the adoption undo', async t => {
  const { store, shared } = fixture(t);
  const { undoToken } = await store.actOnDossier({ dossierId: id, action: 'adopt_prebake' });
  assert.ok(undoToken);
  await store.actOnDossier({ dossierId: id, action: 'complete' });
  assert.equal(store.undoAction({ undoToken }).ok, false);
  assert.equal(store.getSession(id).dossier.archived, true);
  assert.equal(shared().prebakes[id].origin, 'adopted_prebake');
});

test('a legacy pre-bake can be restored, but a removed session cannot be resurrected', async t => {
  const { store, open } = fixture(t, { native: false });
  const action = { dossierId: id, action: 'adopt_prebake' };
  const first = await store.actOnDossier(action);
  assert.ok(first.undoToken);
  assert.equal(store.undoAction(first).ok, true);
  const reopened = open();
  assert.equal(reopened.getSession(id).dossier.origin, 'proactive_prebake');
  const second = await reopened.actOnDossier(action);
  reopened.state.dossiers = [];
  assert.equal(reopened.undoAction(second).ok, false);
  assert.equal(reopened.getSession(id), null);
});

test('an interrupted adoption can be retried with both origins intact', async t => {
  const { store, shared, nativeOrigin } = fixture(t);
  const action = { dossierId: id, action: 'adopt_prebake' };
  for (const writer of ['updateSharedProactivePrebake', 'save']) {
    const injected = t.mock.method(store.sessionAdapter, writer, () => { throw new Error('write failed'); });
    await assert.rejects(store.actOnDossier(action), /write failed/);
    injected.mock.restore();
    assert.equal(nativeOrigin(), 'proactive_prebake');
    assert.equal(shared().prebakes[id].origin, 'proactive_prebake');
  }
  const { undoToken } = await store.actOnDossier(action);
  assert.ok(undoToken);
  const injected = t.mock.method(store.sessionAdapter, 'save', () => { throw new Error('write failed'); });
  assert.throws(() => store.undoAction({ undoToken }), /write failed/);
  injected.mock.restore();
  assert.equal(shared().prebakes[id].origin, 'adopted_prebake');
  assert.equal(nativeOrigin(), 'adopted_prebake');
  assert.equal(store.undoAction({ undoToken }).ok, true);
});
