import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishPrivateFile, readOptional, readOwnedJson } from './dsh-storage.mjs';

// Only an operator can opt in on this Mac. Never mirror this setting to a peer,
// accept an arbitrary provider/patch path, or store account credentials here.
const file = dir => path.join(dir, 'local-chief-account.json');
export const localChiefPatch = fileURLToPath(new URL('./local-chief-account.yml', import.meta.url));

export function localChiefAccount(dir) {
  const setting = dir && readOptional(() => readOwnedJson(dir, file(dir), 512));
  return setting?.version === 1 && setting?.provider === 'deepseek-account' && setting?.allowMeteredUsage === true;
}

export function setLocalChiefAccount(dir, provider, consent) {
  if (provider !== 'default' && !(provider === 'deepseek-account' && consent === '--accept-usage')) {
    throw new Error('本机主动巡检可能消耗当前 Harness 账号余额。仅在同意时使用 deepseek-account --accept-usage，或使用 default 恢复默认。');
  }
  publishPrivateFile(dir, file(dir), JSON.stringify({
    version: 1, provider, allowMeteredUsage: provider === 'deepseek-account',
  }) + '\n');
}
