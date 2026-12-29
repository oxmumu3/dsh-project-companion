import { readFile, writeFile, mkdtemp, mkdir, cp, symlink, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve, relative, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateCompatibility } from './compatibility.mjs';
import { runInSandbox, verifySandbox } from './ci-sandbox.mjs';
const exec = promisify(execFile);
const source = fileURLToPath(new URL('../', import.meta.url));
export async function planSdk(args) {
  if (args.length < 2 || args.length > 3 || args[0] !== '--sdk' || args.length === 3 && args[2] !== '--plan') throw Error('Usage: node scripts/ci-sdk.mjs --sdk EXACT_VERSION [--plan]');
  const metadata = JSON.parse(await readFile(join(source, 'package.json')));
  const sdk = validateCompatibility(metadata, args[1]);
  const dependencies = { ...metadata.dependencies, ...metadata.devDependencies };
  const lock = JSON.parse(await readFile(join(source, 'package-lock.json')));
  const esbuildVersion = lock.packages?.['node_modules/esbuild']?.version;
  if (!/^\d+\.\d+\.\d+$/.test(esbuildVersion ?? '')) throw Error('Missing locked esbuild version');
  dependencies.esbuild = esbuildVersion;
  const rc040 = sdk.startsWith('0.4.0-rc.');
  const rc030 = sdk.startsWith('0.3.');
  const rc030Rc3Plus = rc030 && sdk !== '0.3.0-rc.1' && sdk !== '0.3.0-rc.2';
  const usesToolRegistry = rc040 || rc030 || sdk === '0.2.3-alpha.3';
  dependencies['@deepseek-ai/cordis'] = rc040 ? '4.3.0' : rc030Rc3Plus ? '4.2.1' : rc030 ? '4.2.0' : usesToolRegistry ? '4.2.0-alpha.2' : sdk.startsWith('0.2.3-') ? '4.2.0-alpha.1' : sdk.startsWith('0.2.2-rc.') ? '4.1.0' : sdk === '0.2.0-rc.2' ? '4.0.4' : '4.0.5';
  dependencies['@deepseek-ai/schemastery'] = rc040 ? '3.21.0' : rc030Rc3Plus ? '3.20.1' : rc030 ? '3.20.0' : usesToolRegistry ? '3.20.0-alpha.2' : sdk.startsWith('0.2.3-') ? '3.20.0-alpha.1' : sdk.startsWith('0.2.2-rc.') ? '3.19.0' : sdk === '0.2.0-rc.2' ? '3.18.4' : '3.18.5';
  for (const name of Object.keys(dependencies)) if (name.startsWith('@deepseek-ai/dsh-')) dependencies[name] = sdk;
  for (const name of Object.keys(metadata.peerDependencies ?? {})) if (name.startsWith('@deepseek-ai/dsh-')) dependencies[name] = sdk;
  Object.assign(dependencies, { fflate: '0.8.3', qrcode: '1.5.4' });
  for (const name of ['dsh-storage', 'dsh-storage-domain', 'dsh-storage-json', 'dsh-client-connection', 'dsh-scope']) dependencies['@deepseek-ai/' + name] = sdk;
  if (rc040 || rc030) for (const name of ['dsh-session-store', 'dsh-session-data', 'dsh-session-data-persisted']) dependencies['@deepseek-ai/' + name] = sdk;
  if (usesToolRegistry) for (const name of ['dsh-session-projection', 'dsh-tool-registry-native', 'dsh-tool-registry-ptc']) dependencies['@deepseek-ai/' + name] = sdk;
  else if (sdk.startsWith('0.2.2-rc.') || sdk.startsWith('0.2.3-')) for (const name of ['dsh-session-projection', 'dsh-tool-executor-native', 'dsh-tool-executor-ptc']) dependencies['@deepseek-ai/' + name] = sdk;
  return { sdk, dependencies, compatibilityOverride: false, hooks: false };
}
async function main() {
  const plan = await planSdk(process.argv.slice(2));
  if (process.argv[4] === '--plan') { console.log(JSON.stringify(plan)); return; }
  process.umask(0o077);
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-ci-'));
  const home = join(root, 'home'), carrier = join(root, 'carrier'), stage = join(root, 'source');
  const output = process.env.DSH_CI_OUTPUT ? resolve(process.env.DSH_CI_OUTPUT) : join(root, 'results');
  const inside = relative(source, output);
  if (!inside || inside !== '..' && !inside.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !inside.startsWith('..\\') && !inside.startsWith('../')) throw Error('CI results must be outside the source tree');
  for (const directory of [home, carrier, output]) await mkdir(directory, { recursive: true });
  const env = { PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents'), TMPDIR: root, TMP: root, TEMP: root, LANG: 'en_US.UTF-8', TZ: 'UTC', CI: 'true', NPM_CONFIG_USERCONFIG: join(home, 'npmrc-user'), NPM_CONFIG_GLOBALCONFIG: join(home, 'npmrc-global'), NPM_CONFIG_CACHE: join(root, 'npm-cache'), NPM_CONFIG_IGNORE_SCRIPTS: 'true', DSH_TELEMETRY_DISABLED: '1', DSH_TEST_SDK_VERSION: plan.sdk, NODE_OPTIONS: '--max-old-space-size=128' };
  await writeFile(env.NPM_CONFIG_USERCONFIG, ''); await writeFile(env.NPM_CONFIG_GLOBALCONFIG, '');
  await writeFile(join(carrier, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: plan.dependencies }, null, 2) + '\n');
  const run = async (command, args, cwd, runtime, log, timeout) => {
    try {
      const result = runtime === env ? await exec(command, args, { cwd, env: runtime, timeout, maxBuffer: 4 * 1024 * 1024 }) : await runInSandbox(command, args, { cwd, env: runtime, timeout, maxBuffer: 4 * 1024 * 1024 });
      await writeFile(join(output, log), result.stdout + result.stderr); return result;
    } catch (error) {
      await writeFile(join(output, log), String(error.stdout ?? '') + String(error.stderr ?? ''));
      throw Error(`${log} failed (${error.code ?? error.signal ?? 'unknown'}); see the bounded CI artifact`);
    }
  };
  // Exact public dependencies only; no repository/user npm config or lifecycle hooks.
  await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', '--registry=https://registry.npmjs.org/'], carrier, env, 'dependency-install.log', 180000);
  for (const [name, version] of Object.entries(plan.dependencies)) if (name.startsWith('@deepseek-ai/dsh-')) {
    const actual = JSON.parse(await readFile(join(carrier, 'node_modules', name, 'package.json'))).version;
    if (actual !== version) throw Error('Resolved SDK drift: ' + name);
  }
  await cp(source, stage, { recursive: true, filter: filename => !['.git', 'node_modules', 'ci-results', 'dist'].includes(relative(source, filename).split(/[\\/]/)[0]) });
  await symlink(join(carrier, 'node_modules'), join(stage, 'node_modules'), 'junction');
  const runtime = { ...env, DOT_GUARDED_BRIDGE_ROOT: join(stage, 'vendor/dsh-wechat'), DSH_WECHAT_BRIDGE_ROOT: join(stage, 'vendor/dsh-wechat'), NODE_OPTIONS: '--max-old-space-size=128 --import=' + pathToFileURL(join(stage, 'scripts/ci-network.mjs')).href };
  const network = await verifySandbox({ cwd: stage, env: runtime });
  await writeFile(join(output, 'network-selftest.json'), JSON.stringify(network, null, 2) + '\n');
  await run(process.execPath, ['scripts/build.mjs'], stage, runtime, 'client-build.log', 30000);
  const tests = ["test/peer-resume-followups.test.mjs", "test/standby-projects.test.mjs", "test/workspace-environment.test.mjs", "test/mini-proactive-recovery.test.mjs", "test/host-tool-call.test.mjs", "test/official-channels.test.mjs", "test/host.test.mjs", "test/native-draft.test.mjs", "test/workbench-ui.test.mjs", "test/onboarding-ui.test.mjs", "test/context-client.test.mjs", "test/news-model.test.mjs", "test/compatibility-contract.test.mjs", "test/ci-sandbox.test.mjs", "test/embedded-wechat-pairing.test.mjs", "test/embedded-wechat-auth.test.mjs", "test/bundled-wechat.test.mjs", "test/bundled-wechat-storage.test.mjs", "test/wechat-route.test.mjs", "test/wechat-recovery.test.mjs"];
  const suite = await run(process.execPath, ['--max-old-space-size=128', '--test', '--test-reporter=tap', '--test-concurrency=1', ...tests], stage, runtime, 'suite.tap', 240000);
  const counts = Object.fromEntries([...suite.stdout.matchAll(/^# (tests|pass|fail|skipped|cancelled) (\d+)$/gm)].map(([,key,value]) => [key, Number(value)]));
  await writeFile(join(output, 'suite-counts.json'), JSON.stringify(counts, null, 2) + '\n');
  if (!Number.isSafeInteger(counts.tests) || counts.tests < 383 || counts.pass !== counts.tests || counts.fail !== 0 || counts.skipped !== 0 || counts.cancelled !== 0) throw Error('SDK contracts incomplete, skipped or failed: ' + JSON.stringify(counts));
  const summary = { sdk: plan.sdk, passed: true, counts, network, exactSdkDependencies: true, testFiles: tests.length, hooks: false, compatibilityOverride: false, syntheticHome: true, productionProfileUsed: false, realModelCalls: 0, realMessagesSent: 0, runtimeNonLoopbackAllowed: false, maxOldSpaceMb: 128, suiteTimeoutMs: 240000, dependencyAcquisition: 'public npm registry, without hooks', output };
  await writeFile(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n'); console.log(JSON.stringify(summary));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
