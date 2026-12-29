import test from 'node:test';
import assert from 'node:assert/strict';
import {createBackgroundHealthTracker, classifyBackgroundFailure} from '../src/mobile-bridge/lib/background-health.mjs';
import {createStage4ProactivePulse} from '../src/mobile-bridge/lib/proactive-pulse.mjs';

const missing = 'No API key for provider: deepseek';
test('a headless model missing authorization is distinct from delivery, quota and blank follow-up errors', () => {
  for (const prefix of ['', 'startup warning\n'.repeat(20)]) {
    const tracker = createBackgroundHealthTracker({threshold:1});
    tracker.recordFailure('local_chief',prefix + missing);
    const banner = tracker.activeBanner();
    assert.equal(banner.reasonCode,'model_auth_missing');
    assert.match(banner.hint,/模型/);
    assert.doesNotMatch(JSON.stringify(tracker.serialize()),/provider: deepseek/);
  }
  assert.equal(classifyBackgroundFailure('chief_delivery_failed').code,'delivery_failed');
  assert.equal(classifyBackgroundFailure('empty_follow_up_result').code,'empty_result');
  assert.equal(classifyBackgroundFailure('429 quota exceeded').code,'quota_limited');
  assert.equal(classifyBackgroundFailure('runner_failed').code,'runtime_error');
});

for (const [failure, reason] of [[missing, 'model_auth_missing'],['ACCOUNT_QUOTA: Insufficient Balance', 'balance_insufficient']]) {
test(reason + ' slows down only local model calls, preserves a pending change and recovers once', async () => {
  const ledger = {cursors:{workspace:{token:'A'}}};
  const tracker = createBackgroundHealthTracker({threshold:1});
  const attempts = [];
  let ready = false;
  const pulse = createStage4ProactivePulse({
    ledger, readers:{workspace:{
      readCursor:async ()=>'B',
      readDelta:async ({previous}) => {
        assert.equal(previous,'A');
        return [{id:'synthetic',state:'changed',text:'test'}];
      },
    }},
    runLocalWake: async ({now,events}) => {
      attempts.push(now.getTime());
      assert.equal(events[0].id,'synthetic');
      return ready ? {action:'silent',structured:true} : {action:'failed',error:failure};
    },
    onStageFailure:(...args)=>tracker.recordFailure(...args),
    onStageSuccess:(...args)=>tracker.recordSuccess(...args),
    deliverProactiveMessage:async()=>assert.fail('unexpected delivery'),
  });
  const start=Date.parse('2026-12-01T09:00:00Z');
  const tick = seconds => pulse.tick({now:new Date(start+1000*seconds)});
  await tick(0);
  await tick(91);
  assert.equal(attempts.length,1);
  for (const s of [182,275,390]) await tick(s);
  assert.equal(attempts.length,1);
  assert.equal(ledger.cursors.workspace.token,'A');
  assert.equal(tracker.activeBanner().reasonCode,reason);
  ready = true;
  await tick(1000);
  await tick(1901);
  assert.equal(attempts.length,2);
  assert.equal(ledger.cursors.workspace.token,'B');
  assert.equal(tracker.activeBanner(),null);
});
}

test('a long CLI startup warning cannot mask an account balance failure', () => {
  for (const error of ['ACCOUNT_QUOTA', 'Insufficient Balance']) {
    const result = classifyBackgroundFailure('warning '.repeat(30) + error);
    assert.equal(result.code, 'balance_insufficient');
    assert.match(result.hint, /余额/);
    assert.doesNotMatch(result.detail, /warning/);
  }
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runDshHeadlessTurn } from '../src/mobile-bridge/lib/dsh-runtime-runner.mjs';
import { localChiefAccount, setLocalChiefAccount } from '../src/mobile-bridge/lib/local-chief-account.mjs';

test('only the opted-in local chief can select the account and no key is copied into the patch', async t => {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chief-auth-')));
  t.after(() => fs.rmSync(stateDir,{recursive:true,force:true}));
  const history = [];
  const run = async (options = {}) => runDshHeadlessTurn({
    dshHome: stateDir,
    prompt:'fixture',
    ...options,
    spawnImpl: (_bin, args) => { history.push(args); throw new Error('test stop'); },
  });
  const current = () => history.at(-1);
  assert.equal(localChiefAccount(stateDir),false);
  await run({localChiefStateDir:stateDir});
  assert.ok(!current().includes('--patch'));
  assert.throws(() => setLocalChiefAccount(stateDir,'deepseek-account'));
  setLocalChiefAccount(stateDir,'deepseek-account','--accept-usage');
  assert.equal(localChiefAccount(stateDir),true);
  await run();
  assert.ok(!current().includes('--patch'));
  await run({localChiefStateDir:stateDir,extraEnv:{DEEPSEEK_API_KEY:'fixture'}});
  assert.ok(!current().includes('--patch'));
  if (!process.env.DEEPSEEK_API_KEY) {
    await run({localChiefStateDir:stateDir});
    assert.equal(current()[2],'--patch');
    const yaml = fs.readFileSync(current()[3],'utf8');
    for (const id of ['credentials','authorization','deepseek-account','agent-default-model']) assert.match(yaml,new RegExp('^- id: '+id+'$','m'));
    assert.match(yaml,/provider: deepseek-account/);
    assert.match(yaml,/model: deepseek-flash/);
    assert.doesNotMatch(yaml,/fixture|api[_-]?key|token|password/i);
  }
  setLocalChiefAccount(stateDir,'default');
  assert.equal(localChiefAccount(stateDir),false);
  await run({localChiefStateDir:stateDir});
  assert.ok(!current().includes('--patch'));
});
