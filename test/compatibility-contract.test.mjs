import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {validateCompatibility} from '../scripts/compatibility.mjs';
const metadata=JSON.parse(await readFile(new URL('../package.json',import.meta.url)));
test('published compatibility gate accepts RC4 and RC5 without an override',()=>{for(const version of ['0.2.1-rc.4','0.2.1-rc.5'])assert.equal(validateCompatibility(metadata,version),version);});
test('validated desktop rc1 is explicitly included without an override',()=>{assert.equal(validateCompatibility(metadata,'0.2.2-rc.1'),'0.2.2-rc.1');});
test('exact rc1 carrier plan selects the actual Cordis and schema ABI',async()=>{const {planSdk}=await import('../scripts/ci-sdk.mjs');const plan=await planSdk(['--sdk','0.2.2-rc.1','--plan']);assert.equal(plan.dependencies['@deepseek-ai/cordis'],'4.1.0');assert.equal(plan.dependencies['@deepseek-ai/schemastery'],'3.19.0');for(const name of ['dsh-tool-executor-native','dsh-tool-executor-ptc'])assert.equal(plan.dependencies['@deepseek-ai/'+name],'0.2.2-rc.1');for(const [name,version]of Object.entries(plan.dependencies))if(name.startsWith('@deepseek-ai/dsh-'))assert.equal(version,'0.2.2-rc.1',name);});
test('new official releases fail closed until compatibility is validated',()=>{for(const version of ['0.2.1-rc.6','0.2.2-alpha.2','arbitrary',''])assert.throws(()=>validateCompatibility(metadata,version));});
test('host engine acceptance cannot hide an incompatible required peer',()=>{const changed=structuredClone(metadata);changed.peerDependencies['@deepseek-ai/dsh-agent']='0.2.1-rc.3';assert.throws(()=>validateCompatibility(changed,'0.2.1-rc.4'));});

test('widening only host and peers cannot omit the corresponding matrix run',()=>{const changed=structuredClone(metadata);changed.engines.dsh+=' || 0.2.1-rc.6';for(const name of Object.keys(changed.peerDependencies))if(name.startsWith('@deepseek-ai/dsh-'))changed.peerDependencies[name]+=' || 0.2.1-rc.6';assert.throws(()=>validateCompatibility(changed,'0.2.1-rc.6'));});
test('a missing required peer or duplicate matrix entry cannot create a green gate',()=>{const changed=structuredClone(metadata);delete changed.peerDependencies['@deepseek-ai/dsh-agent'];assert.throws(()=>validateCompatibility(changed,'0.2.1-rc.4'));assert.throws(()=>validateCompatibility(metadata,'0.2.1-rc.4',['0.2.1-rc.4','0.2.1-rc.4']));});
test('CI consumes the same version manifest as the compatibility validator',async()=>{const workflow=await readFile(new URL('../.github/workflows/sdk-compatibility.yml',import.meta.url),'utf8');assert.match(workflow,/node scripts\/compatibility\.mjs --matrix/);assert.match(workflow,/fromJSON\(needs\.latest-official\.outputs\.matrix\)/);});

test('desktop 0.3.0 RC1, RC2, RC3, RC4 and RC5 run native and PTC registry on the released Cordis ABI', async () => {
  const { planSdk } = await import('../scripts/ci-sdk.mjs');
  for (const [sdk, cordis, schemastery] of [['0.3.0-rc.1', '4.2.0', '3.20.0'], ['0.3.0-rc.2', '4.2.0', '3.20.0'], ['0.3.0-rc.3', '4.2.1', '3.20.1'], ['0.3.0-rc.4', '4.2.1', '3.20.1'], ['0.3.0-rc.5', '4.2.1', '3.20.1']]) {
    const { dependencies, compatibilityOverride } = await planSdk(['--sdk', sdk, '--plan']);
    assert.equal(compatibilityOverride, false);
    assert.equal(dependencies['@deepseek-ai/cordis'], cordis);
    assert.equal(dependencies['@deepseek-ai/schemastery'], schemastery);
    for (const name of ['dsh-tool-registry-native', 'dsh-tool-registry-ptc', 'dsh-session-projection', 'dsh-session-store', 'dsh-session-data', 'dsh-session-data-persisted']) {
      assert.equal(dependencies['@deepseek-ai/' + name], sdk);
    }
  }
  assert.ok(metadata.engines.dsh.split(' || ').includes('>=0.3.0-rc.1 <0.4.0-0'));
  assert.ok(metadata.peerDependencies['@deepseek-ai/schemastery'].split(' || ').includes('^3.20.0'));
  assert.throws(() => validateCompatibility(metadata, '0.3.0-alpha.1'));
  assert.throws(() => validateCompatibility(metadata, '0.3.0-rc.6'));
});

test('0.4 RCs pin their host ABI and reject untested versions', async () => {
  const {planSdk} = await import('../scripts/ci-sdk.mjs');
  for (const sdk of ['0.4.0-rc.1', '0.4.0-rc.2']) {
    const {dependencies, compatibilityOverride} = await planSdk(['--sdk', sdk, '--plan']);
    assert.equal(compatibilityOverride, false);
    assert.equal(dependencies['@deepseek-ai/cordis'], '4.3.0');
    assert.equal(dependencies['@deepseek-ai/schemastery'], '3.21.0');
    for (const name of ['dsh-tool-registry-native','dsh-tool-registry-ptc','dsh-session-projection','dsh-session-store','dsh-session-data','dsh-session-data-persisted']) {
      assert.equal(dependencies['@deepseek-ai/' + name], sdk);
    }
    assert.ok(metadata.engines.dsh.split(' || ').includes(sdk));
  }
  for (const version of ['0.4.0-rc.3', '0.4.0', '0.4.1-alpha.1']) {
    assert.throws(() => validateCompatibility(metadata, version));
  }
});
