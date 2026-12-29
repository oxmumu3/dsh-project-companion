import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DotBridgeStore } from '../src/mobile-bridge/lib/dot-store.mjs';
import { createPeerMesh } from '../src/mobile-bridge/lib/peer-mesh.mjs';

const updatedAt = '2026-04-05T10:00:00.000Z';
function fixture(t, cachedSnapshot, online = false, outbox = [], fetchImpl = async () => assert.fail('unexpected request')) {
  const stateDir = mkdtempSync(join(tmpdir(), 'standby-briefs-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const dshHome = join(stateDir, 'dsh');
  mkdirSync(dshHome);
  const store = new DotBridgeStore({ stateDir, dshHome, fetchImpl: async () => assert.fail('unexpected request') });
  const peer = { peerId: 'peer-000000123456', label: 'Workstation', online, cachedSnapshot, baseUrl: 'http://peer.invalid', peerToken: 'synthetic' };
  writeFileSync(join(stateDir, 'peer-mesh.json'), JSON.stringify({ peers: [peer], outbox: outbox.map(item => ({ ...item, peerId: peer.peerId })) }), { mode: 0o600 });
  const mesh = createPeerMesh({ stateDir, store, fetchImpl });
  store.attachPeerMesh(mesh);
  return { store, mesh };
}
const row = (i, workspaceTitle) => ({
  id: 'row-' + i, title: 'Card ' + i, summary: 'Progress ' + i, workspaceTitle,
  status: 'run', archived: false, checklist: [{ id: 'a', text: 'Step', checked: true }], messages: [], updatedAt,
});
const project = title => ({ id: 'ws-' + title, title });

test('offline, online and queued peer cards have the same required mobile properties', async t => {
  for (const online of [false, true]) {
    const { store, mesh } = fixture(t, { dossiers: [row(0, 'Forest')] }, online);
    const snapshot = store.getSnapshot();
    const views = [snapshot.dossiers[0], snapshot.carouselCards[0], store.listAllSessions().sessions[0], store.getSession('row-0').dossier];
    if (!online) views.push((await mesh.federateGetSession('row-0')).dossier);
    for (const view of views) {
      assert.equal(view.peerOnline, online);
      assert.equal(view.isLiveRunning, online);
      assert.equal(view.peerDeviceName, 'Workstation');
      assert.ok(view.statusLabel);
      assert.equal(view.status, online ? 'run' : 'quiet');
      assert.deepEqual(view.timeline, []);
      assert.equal(view.progress, 1);
      assert.ok(view.source && view.relativeTime);
    }
  }
  const { mesh } = fixture(t, {}, false, [
    { kind: 'create_session', status: 'queued_for_peer', id: 'q-1234', workspace: 'Forest', updatedAt },
  ]);
  const queued = mesh.getMergedPeerDossiers()[0];
  assert.equal(queued.status, 'quiet');
  assert.equal(queued.peerOnline, false);
  assert.deepEqual(queued.timeline, []);
});

test('the 120-card export reserves space for other projects after privacy filtering', t => {
  const { store } = fixture(t, {});
  const rows = Array.from({ length: 125 }, (_, i) => row(i, 'Forest'));
  rows.push(row(125, 'Sea'), row(126, 'River'), { ...row(127, 'Hidden'), privacyScope: 'google_isolated' });
  store.listAllSessions = () => ({ sessions: rows });
  const exported = store.exportLocalPeerBundle().dossiers;
  assert.equal(exported.length, 120);
  assert.deepEqual(exported.slice(-3).map(item => item.id), ['row-117', 'row-125', 'row-126']);
});

test('only represented and unambiguous workspaces get details, never grants or stale wiki projects', t => {
  const workspaces = [project('Forest'), project('Sea'), project('River'), project('Lake'), { id: 'other', title: 'LAKE' }];
  const { store, mesh } = fixture(t, {
    workspaces,
    dossiers: [row(0, 'Forest')],
    handoffs: [{ workspace: 'Sea', title: 'Test summary', summary: 'Weather', nextSteps: ['Check charts'], ts: updatedAt },
      { workspace: 'Lake', summary: 'AMBIGUOUS' }, { workspace: 'Retired', summary: 'REVOKED' }],
    portableContext: { entityWikiPages: [{ type: 'project', title: 'Retired', summary: 'REVOKED' }] },
  });
  const { workstreams, authorizedWorkspaces } = store.getSnapshot();
  assert.equal(store.listAuthorizedWorkspaces({ localOnly: true }).length, 0);
  assert.equal(authorizedWorkspaces.some(w => w.label === 'Retired'), false);
  assert.match(workstreams.find(w => w.workspaceTitle === 'Sea').summary, /Weather/);
  assert.match(workstreams.find(w => w.workspaceTitle === 'River').summary, /仅有项目名称/);
  const text = mesh.buildButlerTopologyEnvelope();
  assert.match(text, /Check charts/);
  assert.doesNotMatch(JSON.stringify([workstreams, text]), /AMBIGUOUS|REVOKED/);
});

test('the offline index is bounded and filters protected messages and secondary attachments', t => {
  const workspaces = Array.from({ length: 100 }, (_, i) => project('Forest' + i));
  const { store, mesh } = fixture(t, {
    workspaces, dossiers: workspaces.map((w,i) => ({ ...row(i, w.title), summary: 'x'.repeat(790) })),
    handoffs: [{ workspace: 'Forest0', summary: 'google_isolated PRIVATE', ts: updatedAt }],
    portableContext: { library: { items: [{ title: 'DELETED' }] } },
  });
  const primaryAttachment = { id: 'att-12345678' };
  store.state.messages = [{ id: 'old', privacyScope: 'google_isolated' }];
  store.libraryStore.listPublic = () => ({ items: [
    { title: 'Saved article', primaryAttachment },
    { title: 'TAINTED', primaryAttachment, attachments: [{ id: 'google_isolated' }] },
    { title: 'PRIVATE', primaryAttachment, sourceMessageId: 'old' },
    { title: 'PRIVATE VERSION', primaryAttachment, versions: [{ attachment: { scope: 'google_isolated' } }] },
    { title: 'SECRET password=private', primaryAttachment },
    { title: 'file:///home/example/a', primaryAttachment },
  ] });
  const text = mesh.buildButlerTopologyEnvelope();
  assert.match(text, /Saved article/);
  assert.doesNotMatch(text, /DELETED|TAINTED|PRIVATE|SECRET|file:\/\/|\/home\//);
  assert.ok(text.length < 12500);
});

test('indices stay out of curated-only context and off the online path', async t => {
  const cached = { workspaces: [project('Sea')], dossiers: [row(1, 'Sea')] };
  const { store, mesh } = fixture(t, cached);
  store.getConnectors = () => ({ contextMode: 'curated_only' });
  assert.equal(mesh.buildButlerTopologyEnvelope(), '');
  assert.equal((await mesh.dispatchNewWorkstationSession()).inheritedContext, '');
  const online = fixture(t, cached, true);
  assert.doesNotMatch(online.mesh.buildButlerTopologyEnvelope(), /Progress 1|standby_library/);
});

test('online create, reply and detail return the same projection with no protected message', async t => {
  const ops = [];
  const { mesh } = fixture(t, { workspaces: [project('Sea')] }, true, [], async (_, options) => {
    ops.push(JSON.parse(options.body).op);
    const dossier = row(2, 'Sea');
    return Response.json({
      ok: true, dossier, sessionId: dossier.id, reply: 'Ready',
      messages: [{ role: 'assistant', text: 'PUBLIC' }, { role: 'user', text: 'PRIVATE', scope: 'google_isolated' }],
    });
  });
  const created = await mesh.dispatchNewWorkstationSession({ workspace: 'Sea', title: 'Compose', prompt: 'Start' });
  const replied = await mesh.federateSessionReply(created.sessionId, { text: 'Continue' });
  const detail = await mesh.federateGetSession(created.sessionId);
  assert.deepEqual(ops, ['create', 'reply', 'get']);
  for (const result of [created, replied, detail]) {
    assert.equal(result.dossier.peerOnline, true);
    assert.deepEqual(result.dossier.timeline, []);
    assert.equal(result.dossier.progress, 1);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
  assert.deepEqual(detail.messages.map(m => m.text), ['PUBLIC']);
});

test('a mirrored library entry is searchable by title without inserting the article into the prompt', t => {
  const { store, mesh } = fixture(t, {});
  const attachment = { previewUrl: '/api/attachments/att-example01.pdf', displayName: 'Sample.pdf', kind: 'pdf', sizeBytes: 120 };
  const saved = store.libraryStore.saveItem({
    title: 'Wind forecast', attachment, sourceText: 'BODY_ONLY',
    allowedAttachmentsByPreviewUrl: new Map([[attachment.previewUrl, attachment]]),
  });
  assert.equal(saved.ok, true);
  const indexed = store.libraryStore.listPublic({ query: 'Wind' }).items;
  assert.equal(indexed[0].id, saved.item.id);
  assert.equal(store.getSnapshot().recentLibraryItems[0].id, saved.item.id);
  const text = mesh.buildButlerTopologyEnvelope();
  assert.match(text, /Wind forecast/);
  assert.doesNotMatch(text, /BODY_ONLY|example01/);
});

test('the mobile output list stays capped while representing less active projects', t => {
  const recentOutputs = Array.from({ length: 27 }, (_, i) => ({ ...row(i, i === 26 ? 'Sea' : 'Forest'), kind: 'doc' }));
  const { store } = fixture(t, { recentOutputs, workspaces: [project('Sea'), project('Forest')] });
  const snap = store.getSnapshot();
  assert.equal(snap.recentOutputs.length, 24);
  assert.equal(snap.recentOutputs.at(-1).workspaceTitle, 'Sea');
  assert.equal(snap.workstreams.find(w => w.workspaceTitle === 'Sea').outputCount, 1);
});

test('an explicitly chosen same-title workspace dispatches by its id, and survives live detail refresh', async t => {
  const workspaces = [{ id: 'grantA', title: 'Forest' }, { id: 'grantB', title: 'Forest' }];
  const requests = [];
  const { mesh } = fixture(t, { workspaces }, true, [], async (_, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return Response.json({ ok: true, dossier: row(3, 'Forest'), sessionId: 'row-3', messages: [] });
  });
  const grants = mesh.getMergedPeerWorkspaces();
  assert.notEqual(grants[0].title, grants[1].title);
  const task = { title: 'Compose', prompt: 'Start', workspace: 'Forest' };
  await assert.rejects(mesh.dispatchNewWorkstationSession(task), /归属待核对/);
  await assert.rejects(mesh.dispatchNewWorkstationSession({ ...task, peerId: grants[0].peerId }), /归属待核对/);
  const result = await mesh.dispatchNewWorkstationSession({ ...task, workspace: grants[1].title });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].workspace, 'grantB');
  assert.equal(result.dossier.workspaceTitle, grants[1].title);
  assert.equal((await mesh.federateGetSession('row-3')).dossier.workspaceTitle, grants[1].title);
});

test('offline reply receipts and partial documents cannot pass for a completed turn or full original', async t => {
  const { mesh } = fixture(t, {
    workspaces: [project('Forest')], dossiers: [row(7, 'Forest')],
    recentOutputs: [
      { ...row(8, 'Forest'), hasFullMarkdown: true },
      { ...row(9, 'Forest'), hasFullMarkdown: true, markdown: 'a'.repeat(65537) },
      { ...row(10, 'Forest'), hasFullMarkdown: false, markdown: 'partial' },
      { ...row(11, 'Forest'), hasFullMarkdown: true, markdown: 'full text' },
    ],
  }, false, [{ id: 'q-3', kind: 'session_reply', sessionId: 'row-7', status: 'queued_for_peer', updatedAt }]);
  assert.match(mesh.getMergedPeerDossiers()[0].peerStatusLabel, /已排队/);
  const missing = await mesh.findPeerOutputDetail('row-8');
  assert.equal(missing.hasFullMarkdown, false);
  assert.equal(missing.markdown, undefined);
  for (const id of ['row-9', 'row-10']) assert.equal((await mesh.findPeerOutputDetail(id)).hasFullMarkdown, false);
  assert.equal((await mesh.findPeerOutputDetail('row-11')).markdown, 'full text');
});
