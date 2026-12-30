import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createDotMobileServer} from '../src/mobile-bridge/lib/server.mjs';
import {signPeerRequest} from '../src/mobile-bridge/lib/peer-mesh.mjs';

const path = '/api/peer-node/inspection-balance';
const proId = 'peer-000000000001', miniId = 'peer-000000000002';
const peerToken = 'synthetic-pair-only';

// Feed the actual HTTP server's request listener. Both nodes stay in memory
// and no listener, DNS lookup, tunnel or outbound connection is needed.
async function forwarded(node, url, {method = 'GET', headers = {}, body = ''} = {}) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
    method, url, socket: {remoteAddress:'127.0.0.1'},
    headers: {...Object.fromEntries(new Headers(headers)), 'x-forwarded-for':'192.0.2.1'},
  });
  let status, response;
  await node.server.listeners('request')[0](req, {
    writeHead(code) { status = code; },
    end(bytes) { response = new Response(bytes, {status}); },
  });
  return response;
}

function pair(t) {
  const root = mkdtempSync(join(tmpdir(), 'dot-forwarded-pair-'));
  const pairedAt = new Date().toISOString();
  const calls = [], devices = new Map();
  const deny = async () => assert.fail('external request');
  async function transport(url, options) {
    const {origin, pathname, search} = new URL(url);
    const target = devices.get(origin);
    if (!target) throw Error('not a fixture node');
    const response = await forwarded(target, pathname + search, options);
    calls.push([options.method, pathname, response.status]);
    return response;
  }
  function device(name, instanceId, config) {
    const stateDir = join(root, name);
    const dshHome = join(stateDir, 'dsh');
    mkdirSync(dshHome, {recursive:true});
    writeFileSync(join(stateDir,'peer-mesh.json'), JSON.stringify({instanceId,...config}), {mode:0o600});
    const node = createDotMobileServer({
      stateDir, dshHome, port:0, wechatAuthRoot:stateDir, dotMemoryHome:null, codexHome:null,
      enableBonjour:false, enableTunnel:false, enableRendezvous:false, enableNotifications:false,
      fetchImpl:deny, liveOptions:{agConfig:null},
      peerOptions:{fetchImpl:transport, qoderConfig:null, syncIntervalMs:250},
    });
    devices.set('https://' + name + '.invalid', node);
    return {...node, stateDir};
  }
  t.after(async () => {
    for (const node of [...devices.values()].reverse()) await node.stop();
    rmSync(root, {recursive:true, force:true});
  });
  const pro = device('pro', proId, {pairedHub:{hubId:miniId,peerToken,pairedAt,primaryHubUrl:'https://mini.invalid'}});
  const mini = device('mini', miniId, {peers:[{peerId:proId,peerToken,pairedAt,baseUrl:'https://pro.invalid'}]});
  return {pro, mini, calls};
}

test('automatic signed standby probe confirms both ledgers across the forwarded server boundary', async t => {
  const {pro, mini, calls} = pair(t);
  for (const node of [pro,mini]) assert.equal(node.store.inspection.summary().awaitingPeer, true);
  mini.peerMesh.start();
  const until = Date.now() + 5000;
  while (!mini.peerMesh.listPeers().peers[0].lastSyncAt && Date.now() < until) await delay(20);
  await mini.peerMesh.stop();
  assert.ok(mini.peerMesh.listPeers().peers[0].lastSyncAt, 'activity sync completed');
  assert.deepEqual(calls.slice(0,3), [
    ['GET','/api/peer-node/health',200],
    ['POST',path,200],
    ['GET','/api/peer-node/activity',200],
  ]);
  for (const node of [pro,mini]) {
    const {day, awaitingPeer} = node.store.inspection.summary();
    assert.equal(awaitingPeer,false);
    const ledger = JSON.parse(readFileSync(join(node.stateDir,'inspection-cost',day+'.json'),'utf8'));
    assert.equal(ledger.confirmed,true);
  }
  assert.equal(pro.store.inspection.summary().available + mini.store.inspection.summary().available, 2);
});

test('only the exact forwarded POST reaches the paired hub handler', async t => {
  const {pro,mini} = pair(t);
  for (const [method, route] of [['GET',path],['HEAD',path],['DELETE',path],['POST',path+'/extra'],['POST',path+'/']]) {
    const res = await forwarded(pro,route,{method});
    assert.equal(res.status,404);
    assert.equal((await res.json()).code,'route_not_allowed_remote');
  }
  const body = JSON.stringify(mini.store.inspection.share());
  const signed = instanceId => signPeerRequest({instanceId,peerToken,method:'POST',pathname:path,bodyBytes:body});
  for (const headers of [{},signed('peer-000000000003')]) {
    const res = await forwarded(pro,path,{method:'POST',body,headers});
    assert.equal(res.status,401);
    assert.equal((await res.json()).code,'peer_unauthorized');
  }
  const reverse = await forwarded(mini,path,{method:'POST',body,headers:signed(proId)});
  assert.equal(reverse.status,403);
  assert.equal((await reverse.json()).code,'hub_required');
  for (const node of [pro,mini]) assert.equal(node.store.inspection.summary().awaitingPeer,true);
});
