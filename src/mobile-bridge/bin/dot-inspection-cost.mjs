#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { inspectionBudget, inspectionTopology } from '../lib/inspection-budget.mjs';
import { readPeerMeshConfigSafe } from '../lib/peer-mesh.mjs';

const dir = resolve(
  process.env.DOT_MOBILE_STATE_DIR ||
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dot-mobile-bridge'),
);
const ledger = inspectionBudget({
  dir,
  topology: () => {
    const mesh = readPeerMeshConfigSafe(dir);
    return !mesh && existsSync(join(dir, 'peer-mesh.json'))
      ? { role: 'unsupported' }
      : inspectionTopology(mesh);
  },
});
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'dot-inspection-cost [--day=YYYY-MM-DD] [--json]\n--carry-in=元 仅用于升级当天补记本机旧版开销，只增不减。--close-day 暂停当天后台计费调用',
  );
} else {
  const day = args.find((x) => x.startsWith('--day='))?.slice(6);
  const carry = args.find((x) => x.startsWith('--carry-in='))?.slice(11);
  if (carry !== undefined) {
    if (day || !/^\d{1,4}(?:[.]\d{1,8})?$/.test(carry)) throw Error('补记只支持当天已发生的非负金额');
    ledger.carry(Number(carry));
  }
  if (args.includes('--close-day')) {
    if (day) throw Error('仅可暂停当天');
    ledger.closeDay();
  }
  const data = ledger.summary(day);
  if (args.includes('--json')) console.log(JSON.stringify(data));
  else {
    const money = (n) => (n == null ? '待核' : n.toFixed(5) + ' 元');
    const label = { patrol: '主动巡检', routine: '例行', desktop: '桌面摘要' };
    console.log(data.day + ' 北京时间 · 两端合计目标 ' + data.dailyLimit + ' 元');
    console.log(
      '本机已计 ' +
        money(data.charged) +
        ' · 升级前 ' +
        money(data.carried) +
        ' · 预留 ' +
        money(data.reserved) +
        ' · 可用 ' +
        money(data.available),
    );
    console.log('按模型用量估算。待核与中断保留额度，最终扣费以服务商为准。');
    for (const row of data.recent)
      console.log(
        new Date(Date.parse(row.at) + 28800000).toISOString().slice(11, 19),
        label[row.kind] || row.kind,
        row.reason,
        row.status,
        row.steps ?? '-',
        '步',
        money(row.estimatedCny),
        row.stopReason || '',
      );
  }
}
