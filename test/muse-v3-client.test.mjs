import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {buildMuseViewModel} from '../client/muse/muse-model.js';

let loadedMuseViews;
async function loadMuseViews(t) {
  if (loadedMuseViews) return loadedMuseViews;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dot-muse-views-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const outfile = path.join(dir, 'muse-views.cjs');
  await build({
    absWorkingDir: fileURLToPath(new URL('../', import.meta.url)),
    entryPoints: ['client/muse/muse-views.jsx'],
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    logLevel: 'error',
  });
  loadedMuseViews = createRequire(import.meta.url)(outfile);
  return loadedMuseViews;
}

function runtime() {
  // Stateful React test harness preserving component hook slots across re-renders.
  const hookStore = new Map();
  const stack = [];
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
    }),
    useState: initial => {
      const frame = stack.at(-1);
      const index = frame.cursor++;
      if (!(index in frame.slots)) frame.slots[index] = typeof initial === 'function' ? initial() : initial;
      return [
        frame.slots[index],
        next => { frame.slots[index] = typeof next === 'function' ? next(frame.slots[index]) : next; },
      ];
    },
    useRef: initial => {
      const frame = stack.at(-1);
      const index = frame.cursor++;
      if (!(index in frame.slots)) frame.slots[index] = {current: initial};
      return frame.slots[index];
    },
    useEffect: () => {},
    useMemo: fn => fn(),
  };
  const expand = (node, keyPath = 'root') => {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map((item, i) => expand(item, `${keyPath}[${i}]`)).flat(Infinity).filter(x => x !== null);
    if (typeof node.type === 'function') {
      const id = `${keyPath}:${node.type.name || 'fn'}`;
      let slots = hookStore.get(id);
      if (!slots) { slots = []; hookStore.set(id, slots); }
      stack.push({cursor: 0, slots});
      try { return expand(node.type(node.props), id); } finally { stack.pop(); }
    }
    return {
      ...node,
      children: (node.children ?? []).map((c, i) => expand(c, `${keyPath}.${i}`)).flat(Infinity).filter(x => x !== null),
    };
  };
  return {React, expand};
}

const walk = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of node.children ?? []) walk(child, out);
  return out;
};
const findAll = (tree, predicate) => walk(tree).filter(predicate);
const hasClass = (node, cls) => typeof node?.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls);
const allText = node => {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  return (node.children ?? []).map(allText).join(' ');
};

function sampleActivity(mode = 'standalone') {
  return {
    reachable: true,
    revision: 12,
    counts: {done: 1, wait: 1, stuck: 1, run: 1, total: 3},
    sessions: [
      {
        sessionId: 'sess-stuck',
        projectId: 'proj-alpha',
        projectName: 'Alpha App',
        state: 'stuck',
        title: 'API 测试缺少 Key',
        what: '需要确认测试环境变量',
        at: '2026-11-15T01:00:00.000Z',
        cardId: 'card-1',
        primary: '授权继续',
        primaryAct: 'approve',
      },
      {
        sessionId: 'sess-wait',
        projectId: 'proj-beta',
        projectName: 'Beta Docs',
        state: 'needs_you',
        title: '确认发布说明',
        what: '请你拍板发不发',
        at: '2026-11-15T01:10:00.000Z',
        cardId: 'card-2',
        primary: '同意方案',
        primaryAct: 'approve',
      },
    ],
    projects: [
      {projectId: 'proj-alpha', projectName: 'Alpha App', activeCount: 1, doneCount: 1, updatedAt: '2026-11-15T01:00:00.000Z'},
    ],
    promises: [
      {id: 'prom-1', what: '回复张工报价确认邮件', from: 'Gmail', when: '2026-11-15T05:00:00.000Z', whenText: '今天 13:00', dispatch: true},
    ],
    events: [
      {id: 'ev-1', title: '产品周会', startAt: '2026-11-15T02:00:00.000Z', endAt: '2026-11-15T03:00:00.000Z', location: '3F 会议室'},
      {id: 'ev-2', title: '全天休假预留', allDay: true},
    ],
    sources: [{id: 'gmail', name: 'Gmail', enabled: true, state: 'ok'}],
    connection: {wechat: 'bound'},
    digest: {enabled: true, dailyTime: '09:00', timeZone: 'Asia/Shanghai', deliveryMode: 'wechat_and_desktop', maxDailyNudges: 2, isQuietToday: false},
    profile: {
      revision: 3,
      traits: [
        {id: 't1', category: 'tone', label: '汇报方式', value: '先给结论再附依据'},
      ],
      notes: [
        {id: 'n1', text: '下午三点去高铁站', source: 'desktop', createdAt: '2026-11-15T00:00:00.000Z'},
      ],
    },
    superagent: mode === 'synergy'
      ? {
        mode: 'synergy',
        available: true,
        milestones: [
          {id: 'ms-1', title: '验收登录重构', blocked: false, summary: 'PR #12 待验收'},
        ],
      }
      : {mode: 'standalone', available: false, milestones: []},
  };
}

test('buildMuseViewModel keeps strictly one focus candidate, supports pin swap, dual-mode, traitGroups, threads, and events', () => {
  const now = new Date('2026-11-15T01:30:00.000Z');
  const standalone = buildMuseViewModel({activity: sampleActivity('standalone'), now});
  assert.equal(standalone.mode, 'standalone');
  assert.equal(standalone.focus.key, 'session:proj-beta:card-2');
  assert.ok(standalone.folded.length >= 2);
  assert.equal(standalone.events.length, 2);
  assert.equal(standalone.events[1].timeText, '全天');
  assert.match(standalone.events[0].timeText, /–/);

  // Pinning a folded item swaps it into the single focus slot.
  const swapped = buildMuseViewModel({
    activity: sampleActivity('standalone'),
    now,
    pinnedKey: 'promise:prom-1',
  });
  assert.equal(swapped.focus.key, 'promise:prom-1');
  assert.ok(swapped.folded.some(item => item.key === 'session:proj-beta:card-2'));

  // Synergy mode includes SuperAgent milestones in folded/focus and threads.
  const synergy = buildMuseViewModel({activity: sampleActivity('synergy'), now});
  assert.equal(synergy.mode, 'synergy');
  assert.ok(synergy.folded.some(item => item.key === 'milestone:ms-1'));
  assert.ok(synergy.threads.some(item => item.group === 'attention'));
  assert.ok(synergy.threads.some(item => item.group === 'workspace'));
  assert.ok(synergy.threads.some(item => item.group === 'memory'));
  assert.equal(synergy.traitGroups.find(g => g.category === 'tone').items.length, 1);
});

test('createMuseViews renders 4 tabs, <= 1 .muse-focus-card, IME guard, rhythm controls, and synergy-only kanban action', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const now = new Date('2026-11-15T01:30:00.000Z');
  const standaloneModel = buildMuseViewModel({activity: sampleActivity('standalone'), now});
  const synergyModel = buildMuseViewModel({activity: sampleActivity('synergy'), now});

  // Render Today in standalone mode: verify 4 tabs & strictly 1 focus card & no kanban button in capsule.
  const sent = [];
  const museCalls = [];
  {
    const {React, expand} = runtime();
    const {MuseWorkbench} = createMuseViews(React);
    const tree = expand(React.createElement(MuseWorkbench, {
      model: standaloneModel,
      tab: 'today',
      capsuleDraft: '一条测试指令',
      onSendChat: text => sent.push(text),
      onMuseAct: payload => museCalls.push(payload),
    }));
    const tabs = findAll(tree, n => n?.type === 'button' && typeof n.props?.['data-muse-tab'] === 'string');
    assert.equal(tabs.length, 4);
    assert.deepEqual(tabs.map(t => allText(t).trim()), ['今天', '脉络', '记忆', '连接']);

    const focusCards = findAll(tree, n => hasClass(n, 'muse-focus-card'));
    assert.equal(focusCards.length, 1);

    // Capsule IME composing guard must NOT submit on Enter.
    const capInput = findAll(tree, n => n?.type === 'input' && n.props?.['data-muse-capsule-input'])[0];
    assert.ok(capInput);
    let prevented = false;
    capInput.props.onKeyDown({key: 'Enter', shiftKey: false, keyCode: 229, nativeEvent: {isComposing: true}, preventDefault: () => { prevented = true; }});
    assert.equal(sent.length, 0);
    assert.equal(prevented, false);

    capInput.props.onKeyDown({key: 'Enter', shiftKey: false, keyCode: 13, nativeEvent: {isComposing: false}, preventDefault: () => { prevented = true; }});
    assert.deepEqual(sent, ['一条测试指令']);
    assert.equal(prevented, true);

    // Standalone mode must NOT show "入看板" in Capsule.
    assert.equal(findAll(tree, n => n.props?.['data-muse-queue-pending']).length, 0);
  }

  // Render Synergy mode Capsule & verify "入看板" button appears.
  {
    const {React, expand} = runtime();
    const {MuseWorkbench} = createMuseViews(React);
    const tree = expand(React.createElement(MuseWorkbench, {
      model: synergyModel,
      tab: 'today',
      capsuleDraft: '帮我加到看板',
      onMuseAct: payload => museCalls.push(payload),
    }));
    assert.equal(findAll(tree, n => n.props?.['data-muse-queue-pending']).length, 1);
  }

  // Render Connections tab and change rhythm <select>.
  {
    const {React, expand} = runtime();
    const {MuseWorkbench} = createMuseViews(React);
    const tree = expand(React.createElement(MuseWorkbench, {
      model: standaloneModel,
      tab: 'connections',
      onMuseAct: payload => museCalls.push(payload),
    }));
    const timeSelect = findAll(tree, n => n?.type === 'select' && n.props?.['data-muse-rhythm-time'])[0];
    assert.ok(timeSelect);
    timeSelect.props.onChange({target: {value: '08:00'}});
    assert.deepEqual(museCalls.at(-1), {action: 'rhythm_configure', dailyTime: '08:00'});
  }

  // Render Memory tab and verify note input IME guard.
  {
    const {React, expand} = runtime();
    const {MuseWorkbench} = createMuseViews(React);
    const tree = expand(React.createElement(MuseWorkbench, {
      model: standaloneModel,
      tab: 'memory',
      onMuseAct: payload => museCalls.push(payload),
    }));
    const noteInput = findAll(tree, n => n?.type === 'input' && n.props?.['data-muse-note-input'])[0];
    assert.ok(noteInput);
    const before = museCalls.length;
    noteInput.props.onKeyDown({key: 'Enter', shiftKey: false, keyCode: 229, nativeEvent: {isComposing: true}, preventDefault: () => {}});
    assert.equal(museCalls.length, before);
  }
});

test('muse.css uses --dot-* semantic tokens without raw hex/rgb, uses @container muse, and uses two-level button selectors', async () => {
  const css = await fs.readFile(new URL('../client/muse/muse.css', import.meta.url), 'utf8');
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(noComments), false, 'muse.css must not hardcode hex colors');
  assert.equal(/\brgba?\s*\(/.test(noComments), false, 'muse.css must not hardcode rgb()/rgba() colors');
  assert.match(noComments, /\.muse-today-prebakes\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*gap:\s*6px;/);
  assert.match(noComments, /\.muse-today-prebakes \.muse-session-dot\s*\{[^}]*margin:\s*0;/);
  assert.match(noComments, /\.muse-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);[^}]*gap:\s*28px;/);
  assert.match(noComments, /container-type:\s*inline-size;/);
  assert.match(noComments, /container-name:\s*muse;/);
  assert.match(noComments, /@container\s+muse\s*\(\s*max-width:\s*740px\s*\)/);
  assert.match(noComments, /\.pc_dot_muse\s+\.muse-btn-primary\b/);
  assert.match(noComments, /\.pc_dot_muse\s+\.muse-nav-btn\b/);
});

test('buildMuseViewModel & MuseTodayView support Half-Step 1 editable draft slip with Escape cancel and onSaveDraft', async t => {
  const {createMuseViews} = await loadMuseViews(t);

  const model = buildMuseViewModel({
    activity: {
      access: {count: 1, workspaces: [{id: 'ws-1', label: 'Alpha'}]},
      workspaceBrief: {
        title: '刚读懂你勾选的 1 个工作区',
        text: '• Alpha（刚关注的工作区）：核心服务已联调',
        workspaces: [{id: 'ws-1', label: 'Alpha', summary: '核心服务已联调', statusText: '刚关注的工作区'}],
      },
      promises: [
        {id: 'prom-1', what: '给 Alpha 发本周进度同步', whenText: '今天 18:00', source: 'dida', status: 'open'},
      ],
      promiseDrafts: {
        'prom-1': {
          promiseId: 'prom-1',
          text: '【拟办草稿】围绕「给 Alpha 发本周进度同步」先把本周结论发出来。',
          kind: 'smart',
        },
      },
      sessions: [],
      events: [],
    },
    muse: {
      superagent: {mode: 'standalone', milestones: []},
      profile: {traits: [{id: 't1', category: 'tone', label: '汇报方式', value: '先给结论'}], notes: []},
    },
  });

  assert.equal(model.focus.kind, 'promise');
  assert.equal(model.focus.editableDraft, true);
  assert.match(model.focus.draftSlip, /先把本周结论发出来/);
  assert.equal(model.focus.primaryAction.type, 'dispatch_promise');
  assert.equal(model.focus.primaryAction.promiseId, 'prom-1');
  assert.equal(model.focus.primaryAction.draftText, model.focus.draftSlip);

  const {React, expand} = runtime();
  const findAll = (tree, pred, acc = []) => {
    if (!tree || typeof tree !== 'object') return acc;
    if (Array.isArray(tree)) { for (const x of tree) findAll(x, pred, acc); return acc; }
    if (pred(tree)) acc.push(tree);
    for (const c of tree.children ?? []) findAll(c, pred, acc);
    return acc;
  };
  const findProp = (tree, prop) => findAll(tree, n => n.props && prop in n.props && n.props[prop] !== false && n.props[prop] !== undefined);

  const {MuseTodayView} = createMuseViews(React);
  const savedCalls = [];
  const renderToday = () => expand(React.createElement(MuseTodayView, {
    model,
    busy: false,
    onAction: async () => {},
    onSaveDraft: async (focusItem, nextText) => { savedCalls.push({promiseId: focusItem.promiseId, nextText}); },
    onPinFocus: () => {},
    onAsk: () => {},
    onOpenProject: () => {},
    onOpenWorkspacePicker: () => {},
    onOpenTab: () => {},
  }));

  let tree = renderToday();
  assert.equal(findProp(tree, 'data-muse-draft-slip').length, 1);
  assert.equal(findProp(tree, 'data-muse-draft-editor').length, 0);

  // Click [改两句] -> editor opens.
  const editBtn = findProp(tree, 'data-muse-draft-edit')[0];
  assert.ok(editBtn);
  editBtn.props.onClick();
  tree = renderToday();
  const editor = findProp(tree, 'data-muse-draft-editor')[0];
  assert.ok(editor);

  // Change text then press Escape -> cancels cleanly without saving.
  editor.props.onChange({target: {value: '临时改动未保存'}});
  let prevented = false;
  editor.props.onKeyDown({key: 'Escape', preventDefault() { prevented = true; }});
  assert.equal(prevented, true);
  tree = renderToday();
  assert.equal(findProp(tree, 'data-muse-draft-editor').length, 0);
  assert.equal(savedCalls.length, 0);

  // Re-open editor, update draft, and save.
  findProp(tree, 'data-muse-draft-edit')[0].props.onClick();
  tree = renderToday();
  findProp(tree, 'data-muse-draft-editor')[0].props.onChange({target: {value: '正式定稿草稿'}});
  tree = renderToday();
  await findProp(tree, 'data-muse-draft-save')[0].props.onClick();
  tree = renderToday();
  assert.equal(savedCalls.length, 1);
  assert.deepEqual(savedCalls[0], {promiseId: 'prom-1', nextText: '正式定稿草稿'});
  assert.equal(findProp(tree, 'data-muse-draft-editor').length, 0);
});

test('buildMuseViewModel renders first-aha focus card + workspace brief in MuseBriefDialog + agent note badge in MuseMemoryView', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const collectText = node => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(' ');
    return (node.children ?? []).map(collectText).join(' ');
  };
  const {MuseBriefDialog, MuseMemoryView} = createMuseViews(React);

  const model = buildMuseViewModel({
    activity: {
      access: {count: 2, workspaces: [{id: 'ws-a', label: 'Alpha'}, {id: 'ws-b', label: 'Beta'}]},
      workspaceBrief: {
        title: '刚读懂你勾选的 2 个工作区',
        text: '• Alpha（刚关注的工作区）：完成支付回调整理\n• Beta（1 件事在推进）：补齐回归脚本',
        workspaces: [
          {id: 'ws-a', label: 'Alpha', statusText: '刚关注的工作区', summary: '完成支付回调整理'},
          {id: 'ws-b', label: 'Beta', statusText: '1 件事在推进', summary: '补齐回归脚本'},
        ],
      },
      sessions: [],
      events: [],
      promises: [],
    },
    muse: {
      digest: {lastDigest: null, dailyTime: '09:00', enabled: true, isQuietToday: false},
      superagent: {mode: 'standalone', milestones: []},
      profile: {
        traits: [],
        notes: [{id: 'n-agent', text: '周三下午出差', category: 'schedule', source: 'agent', createdAt: '2026-11-15T01:00:00.000Z'}],
      },
    },
  });

  assert.equal(model.focus.kind, 'first-aha');
  assert.equal(model.focus.title, '刚读懂你勾选的 2 个工作区');
  assert.equal(model.workspaceRows.length, 2);
  assert.equal(model.workspaceRows[0].statusText, '刚关注的工作区');
  assert.equal(model.workspaceRows[1].summary, '补齐回归脚本');

  const briefTree = expand(React.createElement(MuseBriefDialog, {open: true, model, onClose: () => {}, onAsk: () => {}}));
  const briefText = collectText(briefTree);
  assert.match(briefText, /完成支付回调整理/);
  assert.match(briefText, /补齐回归脚本/);

  const memTree = expand(React.createElement(MuseMemoryView, {model, busy: false, onMuseAct: async () => {}, onAsk: () => {}}));
  const memText = collectText(memTree);
  assert.match(memText, /对话顺手记/);
  assert.match(memText, /周三下午出差/);
});

test('MuseMemoryView renders stale project memory review cards and dispatches archive or keep actions', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const findAll = (node, pred, acc = []) => {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) { for (const x of node) findAll(x, pred, acc); return acc; }
    if (pred(node)) acc.push(node);
    for (const c of node.children ?? []) findAll(c, pred, acc);
    return acc;
  };
  const findProp = (node, prop) => findAll(node, n => n.props && prop in n.props && n.props[prop] !== false && n.props[prop] !== undefined);
  const {MuseMemoryView} = createMuseViews(React);

  const actions = [];
  const model = buildMuseViewModel({
    activity: {sessions: [], events: [], promises: []},
    muse: {
      digest: {lastDigest: null, dailyTime: '09:00', enabled: true, isQuietToday: false},
      superagent: {mode: 'standalone', milestones: []},
      profile: {traits: [], notes: []},
      staleProjectMemories: [
        {
          id: 'stale-99',
          projectRoot: '/tmp/alpha',
          projectLabel: 'Alpha',
          kind: 'blocker',
          text: '支付回调验签偶发超时',
          reason: 'progress.md 已有对应完成记录',
        },
      ],
    },
  });

  const tree = expand(React.createElement(MuseMemoryView, {
    model,
    busy: false,
    onMuseAct: async payload => { actions.push(payload); },
    onAsk: () => {},
  }));
  assert.equal(findProp(tree, 'data-muse-stale-memories').length, 1);
  await findProp(tree, 'data-muse-stale-archive')[0].props.onClick();
  await findProp(tree, 'data-muse-stale-keep')[0].props.onClick();
  assert.deepEqual(actions, [
    {action: 'project_memory_archive_stale', projectRoot: '/tmp/alpha', memoryId: 'stale-99'},
    {action: 'project_memory_keep_stale', projectRoot: '/tmp/alpha', memoryId: 'stale-99'},
  ]);
});

const v10Snapshot = {
  dossiers: [
    {id: 'doc', title: '上线使用手册', workspaceTitle: 'Writing/', status: 'done', artifactKind: 'doc', artifactWordCount: 1650},
    {id: 'running', title: '跑回归', workspaceTitle: 'Agent', state: 'doing', progress: 0.65},
    {id: 'archived', title: '旧提案', workspaceTitle: 'Finvo/', status: 'done', archived: true},
    {id: 'wait', title: '确认排期', workspaceTitle: '/work/Agent/', state: 'stuck', checklist: [{id: '1', checked: true}, {id: '2', checked: false}]},
    {id: 'quiet', title: '收拢素材', workspaceTitle: '', status: 'quiet'},
  ],
  memoryItems: [
    {id: 'm1', text: '报价先用英文', active: true, category: 'preference', provenance: '来自 Finvo 对话', effect: '用于报价邮件'},
  ],
  routines: [
    {id: 'daily-digest', title: '晨报', active: true, scheduleLabel: '每日 09:00', lastReceipt: '今早找到两件待拍板事项'},
  ],
  connectors: [
    {id: 'mac_bridge', group: 'mac_base', connected: true, enabled: true, statusText: '已连接'},
    {id: 'workspace_grants', group: 'mac_base', enabled: true, canToggle: true},
    {id: 'google_suite', group: 'external_apps', connected: false, enabled: false, canToggle: true},
    {id: 'flomo', group: 'external_apps', connected: true, enabled: true, canToggle: true},
    {id: 'dida', group: 'external_apps', connected: false, enabled: false, canToggle: true},
    {id: 'wechat', group: 'external_apps', connected: false, enabled: false, canToggle: false},
  ],
  contextMode: 'full_local',
  mountedWorkspaces: ['Agent/', 'Finvo'],
  mobile: {paired: true, pairedCount: 2},
};

test('Muse v10 maps the four status states and excludes archived work from Today', () => {
  const model = buildMuseViewModel({activity: sampleActivity(), muse: v10Snapshot});
  assert.deepEqual(model.carouselCards.map(card => [card.id, card.workspaceTitle, card.status, card.statusLabel]), [
    ['wait', 'Agent', 'wait', '待你拍板'],
    ['running', 'Agent', 'run', '推进中'],
    ['doc', 'Writing', 'done', '成稿就绪'],
    ['quiet', '个人事务', 'quiet', '跟进中'],
  ]);
  assert.equal(model.todayFocus.id, 'wait');
  assert.deepEqual(model.sessionGroups.map(group => [group.workspaceTitle, group.items.map(item => item.id)]), [
    ['Agent', ['wait', 'running']],
    ['Writing', ['doc']],
    ['个人事务', ['quiet']],
  ]);
  assert.deepEqual(model.archivedSessions.map(item => item.id), ['archived']);
  assert.equal(buildMuseViewModel({activity: sampleActivity(), muse: {dossiers: []}}).todayFocus, null);
});

test('Muse v10 labels progress only from a document or a populated checklist', () => {
  const model = buildMuseViewModel({muse: {dossiers: [
    ...v10Snapshot.dossiers,
    {id: 'zero-words', artifactKind: 'doc', artifactWordCount: 0},
    {id: 'empty-checklist', artifactKind: 'todo', checklist: [], progress: 0},
  ]}});
  const labels = new Map(model.carouselCards.map(({id, progressLabel}) => [id, progressLabel]));
  assert.equal(labels.get('wait'), '1/2 步');
  assert.equal(labels.get('doc'), '完整成稿 · 1650 字');
  assert.equal(labels.get('zero-words'), '完整成稿 · 0 字');
  assert.equal(labels.get('running'), '');
  assert.equal(labels.get('empty-checklist'), '');
});

test('Muse v10 demotes stale wait (> 7 days) below active run in carouselCards', () => {
  const now = new Date('2026-11-30T15:00:00.000Z');
  const model = buildMuseViewModel({
    now,
    muse: {
      dossiers: [
        {id: 'quiet', title: '跟进', status: 'quiet', updatedAt: '2026-11-30T14:00:00.000Z'},
        {id: 'doc', title: '成稿', status: 'done', artifactKind: 'doc', artifactWordCount: 100, updatedAt: '2026-11-30T14:00:00.000Z'},
        {id: 'stale-wait', title: '陈年拍板', status: 'wait', updatedAt: '2026-11-19T14:00:00.000Z'},
        {id: 'run', title: '实时推进', status: 'run', updatedAt: '2026-11-30T14:30:00.000Z'},
        {id: 'fresh-wait', title: '新鲜拍板', status: 'wait', updatedAt: '2026-11-28T14:00:00.000Z'},
      ],
    },
  });
  assert.deepEqual(
    model.carouselCards.map(card => card.id),
    ['fresh-wait', 'run', 'stale-wait', 'doc', 'quiet'],
  );
  assert.equal(model.todayFocus.id, 'fresh-wait');
});

test('Muse v10 shows the active cards, opens native sessions and restores an archived session', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const model = buildMuseViewModel({muse: v10Snapshot});
  const actions = [];
  const opened = [];
  const render = tab => expand(React.createElement(MuseWorkbench, {
    model, tab, onMuseAct: payload => actions.push(payload), onOpenSession: id => opened.push(id),
  }));
  const today = render('today');
  assert.deepEqual(findAll(today, item => hasClass(item, 'muse-focus-card')).map(item => item.props['data-muse-focus-card']), ['session']);
  assert.equal(findAll(today, item => item.props['data-muse-session-open'] === 'archived').length, 0);
  const tree = render('threads');
  assert.match(allText(tree), /在办/);
  for (const status of ['wait', 'run', 'done', 'quiet']) {
    assert.ok(findAll(tree, item => hasClass(item, 'muse-session-dot') && hasClass(item, `is-${status}`)).length);
  }
  assert.match(allText(tree), /1\/2 步/);
  assert.match(allText(tree), /完整成稿 · 1650 字/);
  assert.doesNotMatch(allText(tree), /65%/);
  const toggle = findAll(tree, item => item.props['data-muse-session-toggle'] === 'wait')[0];
  assert.equal(toggle?.type, 'button');
  assert.equal(toggle.props['aria-expanded'], false);
  await toggle.props.onClick();
  const expanded = render('threads');
  assert.equal(findAll(expanded, item => item.props['data-muse-session-toggle'] === 'wait')[0].props['aria-expanded'], true);
  const tray = findAll(expanded, item => item.props['data-muse-session-thread'] === 'wait')[0];
  const open = findAll(tray, item => item.props['data-muse-session-open'] === 'wait')[0];
  assert.equal(allText(open), '打开完整会话 ›');
  open.props.onClick();
  findAll(tree, item => item.props['data-muse-session-complete'] === 'wait')[0].props.onClick();
  const archive = findAll(tree, item => item.props['data-muse-session-archive'])[0];
  assert.equal(archive.type, 'details');
  assert.equal(archive.props.open, undefined);
  assert.match(allText(archive), /查看历史会话（1）/);
  findAll(archive, item => item.props['data-muse-session-reopen'] === 'archived')[0].props.onClick();
  assert.deepEqual(opened, ['wait']);
  assert.deepEqual(actions, [
    {action: 'session_read', id: 'wait'},
    {action: 'dossier_act', id: 'wait', operation: 'complete'},
    {action: 'dossier_act', id: 'archived', operation: 'reopen'},
  ]);
});

test('Muse v10 renders memory provenance, effects, real routine receipts, and grouped connector state', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const model = buildMuseViewModel({muse: v10Snapshot});
  const actions = [];
  const render = tab => expand(React.createElement(MuseWorkbench, {model, tab, onMuseAct: payload => actions.push(payload)}));
  const memory = render('memory');
  assert.match(allText(memory), /来自 Finvo 对话.*用于报价邮件/);
  assert.match(allText(memory), /今早找到两件待拍板事项/);
  findAll(memory, item => item.props['data-muse-memory-toggle'] === 'm1')[0].props.onClick();
  findAll(memory, item => item.props['data-muse-note-delete'] === 'm1')[0].props.onClick();
  const connections = render('connections');
  assert.deepEqual(findAll(connections, item => item.props['data-muse-connector-group']).map(item => item.props['data-muse-connector-group']), [
    'mac_base', 'external_apps', 'iphone_system',
  ]);
  assert.match(allText(connections), /已开 3\/6 项/);
  assert.match(allText(connections), /Agent · Finvo/);
  assert.match(allText(connections), /2 台手机/);
  const external = findAll(connections, item => item.props['data-muse-connector-group'] === 'external_apps')[0];
  assert.deepEqual(findAll(external, item => item.props['data-muse-connector']).map(item => item.props['data-muse-connector']), [
    'google_suite', 'flomo', 'dida', 'wechat',
  ]);
  findAll(external, item => item.props['data-muse-connector-toggle'] === 'flomo')[0].props.onClick();
  assert.deepEqual(actions, [
    {action: 'memory_item', id: 'm1', active: false},
    {action: 'memory_item', id: 'm1', remove: true},
    {action: 'connector_toggle', id: 'flomo', enabled: false},
  ]);
});

test('Muse v10 counts only iPhone permissions an actual paired device reported', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseConnectionsView} = createMuseViews(React);
  const iphoneSystem = [{id: 'ios_eventkit', enabled: true, statusText: '已同步日历与提醒'}];
  const render = paired => expand(React.createElement(MuseConnectionsView, {
    model: buildMuseViewModel({muse: {...v10Snapshot, mobile: {paired, iphoneSystem}}}),
  }));
  const paired = render(true);
  const unpaired = render(false);
  assert.match(allText(paired), /已开 4\/7 项/);
  assert.match(allText(paired), /已同步日历与提醒/);
  assert.match(allText(unpaired), /已开 3\/6 项/);
  assert.doesNotMatch(allText(unpaired), /已同步日历与提醒/);
  const health = findAll(paired, item => item.props['data-muse-connector'] === 'ios_health')[0];
  assert.match(allText(health), /在手机查看/);
});

test('Muse Day-0 onboarding, dual-platform download/pair dialog, and status groups', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseTodayView, MuseThreadsView, MuseMobilePairDialog} = createMuseViews(React);
  const model = buildMuseViewModel({
    muse: {
      ...v10Snapshot,
      mountedWorkspaces: [{id: 'w1', label: 'Agent'}],
      mobile: {paired: false, available: true, bridgeActive: true},
      dossiers: [
        {id: 's1', title: 'A', workspaceTitle: 'W1', status: 'wait'},
        {id: 's2', title: 'B', workspaceTitle: 'W2', status: 'quiet'},
        {id: 's3', title: 'C', workspaceTitle: 'W3', status: 'quiet'},
        {id: 's4', title: 'D', workspaceTitle: 'W4', status: 'quiet'},
      ],
    },
  });

  const day0Actions = [];
  const findProp = (node, prop) => findAll(node, item => item?.props && Object.hasOwn(item.props, prop));
  const today = expand(React.createElement(MuseTodayView, {
    model,
    workspaceOnboarding: {
      needed: true,
      skipped: false,
      items: [{id: 'project_1', label: 'Agent', sessionCount: 12}],
      selectedIds: ['project_1'],
      onConfirm: () => day0Actions.push('confirm'),
      onSkip: () => day0Actions.push('skip'),
    },
  }));
  assert.equal(findProp(today, 'data-muse-day0-workspaces').length, 1);
  assert.equal(findProp(today, 'data-muse-mobile-hero').length, 1);
  assert.equal(findAll(today, item => hasClass(item, 'muse-focus-card')).length, 1);
  findProp(today, 'data-muse-day0-confirm')[0].props.onClick();
  findProp(today, 'data-muse-day0-skip')[0].props.onClick();
  assert.deepEqual(day0Actions, ['confirm', 'skip']);

  const postSetupToday = expand(React.createElement(MuseTodayView, {
    model,
    workspaceOnboarding: {needed: false, skipped: false},
  }));
  assert.equal(findProp(postSetupToday, 'data-muse-context-hint').length, 1);

  const sessions = expand(React.createElement(MuseThreadsView, {model}));
  const groups = findProp(sessions, 'data-muse-status-group');
  assert.deepEqual(groups.map(group => group.props['data-muse-status-group']), ['wait', 'quiet']);
  assert.deepEqual(findProp(groups[1], 'data-muse-session-toggle').map(row => row.props['data-muse-session-toggle']), ['s2', 's3', 's4']);

  const pairDialog = expand(React.createElement(MuseMobilePairDialog, {
    open: true,
    pair: {
      pin: '123456',
      pinFormatted: '123 · 456',
      qrViewBox: '0 0 64 64',
      qrPathD: 'M0 0h1v1z',
      iosDownloadQr: {qrViewBox: '0 0 64 64', qrPathD: 'M1 1h2v2z'},
      androidDownloadQr: {qrViewBox: '0 0 64 64', qrPathD: 'M2 2h3v3z'},
    },
  }));
  assert.equal(findProp(pairDialog, 'data-muse-download-platform').length, 2);
  assert.equal(findProp(pairDialog, 'data-muse-download-qr').length, 1);
  assert.equal(findProp(pairDialog, 'data-muse-mobile-installed-toggle').length, 1);
  assert.equal(findProp(pairDialog, 'data-muse-mobile-pin')[0].props['data-muse-mobile-pin'], '123456');
});

test('MuseConnectionsView triggers direct 1-click auth for disconnected external apps and shows waiting/error inline', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseConnectionsView} = createMuseViews(React);
  const model = buildMuseViewModel({
    muse: {
      ...v10Snapshot,
      connectors: [
        {id: 'mac_bridge', group: 'mac_base', connected: true, enabled: true, statusText: '已连接'},
        {id: 'workspace_grants', group: 'mac_base', enabled: true, canToggle: true},
        {id: 'google_suite', group: 'external_apps', connected: false, enabled: false, canToggle: true, statusText: '待授权'},
        {id: 'flomo', group: 'external_apps', connected: true, enabled: true, canToggle: true, statusText: '已授权'},
      ],
    },
  });
  const actions = [];
  const authCalls = [];
  const tree = expand(React.createElement(MuseConnectionsView, {
    model,
    onMuseAct: payload => actions.push(payload),
    onStartConnectorAuth: id => authCalls.push(id),
    renderConnectionsHost: () => React.createElement('div', {'data-google-suite-connect': true}, 'host'),
  }));
  const googleAuthBtns = findAll(tree, item => item.props['data-muse-connector-auth'] === 'google_suite');
  assert.equal(googleAuthBtns.length, 1);
  assert.equal(findAll(tree, item => item.props['data-muse-connector-toggle'] === 'google_suite').length, 0);
  googleAuthBtns[0].props.onClick();
  assert.deepEqual(authCalls, ['google_suite']);
  assert.deepEqual(actions, []);

  const waitingTree = expand(React.createElement(MuseConnectionsView, {
    model,
    connectorAuth: {id: 'google_suite', phase: 'waiting', label: 'Google', url: 'https://accounts.google.com/o/oauth2/v2/auth?x=1', remaining: 185},
    onStartConnectorAuth: id => authCalls.push(id),
  }));
  assert.equal(findAll(waitingTree, item => item.props['data-muse-connector-auth-waiting'] === 'google_suite').length, 1);
  assert.match(allText(waitingTree), /等待授权…/);
  assert.match(allText(waitingTree), /没弹出？点此打开/);

  const errorTree = expand(React.createElement(MuseConnectionsView, {
    model,
    connectorAuth: {id: 'google_suite', phase: 'error', message: '暂时连不到 Google 授权接口'},
    onStartConnectorAuth: id => authCalls.push(id),
  }));
  assert.equal(findAll(errorTree, item => item.props['data-muse-connector-auth-error'] === 'google_suite').length, 1);

  const flomoToggle = findAll(tree, item => item.props['data-muse-connector-toggle'] === 'flomo');
  assert.equal(flomoToggle.length, 1);
  flomoToggle[0].props.onClick();
  assert.deepEqual(actions, [{action: 'connector_toggle', id: 'flomo', enabled: false}]);
});

test('MuseConnectionsView renders multi-account Google Workspace MCP card with direct service toggles and zero legacy contradiction copy', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseConnectionsView} = createMuseViews(React);
  const model = buildMuseViewModel({
    muse: {
      ...v10Snapshot,
      connectors: [
        {id: 'mac_bridge', group: 'mac_base', connected: true, enabled: true, statusText: '已连接'},
        {id: 'workspace_grants', group: 'mac_base', enabled: true, canToggle: true},
        {id: 'google_suite', group: 'external_apps', connected: true, enabled: true, canToggle: false, statusText: '已开启'},
        {id: 'flomo', group: 'external_apps', connected: false, enabled: false, canToggle: false, statusText: '待连接'},
      ],
    },
  });

  const authCalls = [];
  const toggleCalls = [];
  const disconnectCalls = [];

  // 1. Disconnected initial state with legacy migration notice
  const emptyTree = expand(React.createElement(MuseConnectionsView, {
    model,
    googleMcp: {configured: false, accounts: []},
    legacyGoogleConfigured: true,
    onStartGoogleMcpAuth: opts => authCalls.push(opts),
    onToggleGoogleMcpService: (...args) => toggleCalls.push(args),
    onDisconnectGoogleMcpAccount: id => disconnectCalls.push(id),
  }));
  const emptyText = allText(emptyTree);
  assert.doesNotMatch(emptyText, /已启用 0\/3/);
  assert.doesNotMatch(emptyText, /启用只读来源/);
  assert.equal(findAll(emptyTree, item => item.props['data-muse-connector'] === 'google_suite').length, 0);
  assert.equal(findAll(emptyTree, item => item.props['data-muse-google-mcp-legacy-hint']).length, 1);
  const firstConnectBtn = findAll(emptyTree, item => item.props['data-muse-google-mcp-connect']);
  assert.equal(firstConnectBtn.length, 1);
  assert.match(allText(firstConnectBtn[0]), /连接 Google 账号/);
  firstConnectBtn[0].props.onClick();
  assert.deepEqual(authCalls[0], {addAccount: false});

  // 2. Multi-account connected state with direct service toggles, re-auth, disconnect, and + 添加账号
  const multiTree = expand(React.createElement(MuseConnectionsView, {
    model,
    googleMcp: {
      configured: true,
      accounts: [
        {
          id: 'gws_1',
          email: 'alice@example.com',
          services: [
            {id: 'gmail', label: 'Gmail', granted: true, enabled: true},
            {id: 'calendar', label: '日历', granted: true, enabled: true},
            {id: 'docs', label: 'Docs', granted: true, enabled: true},
            {id: 'sheets', label: 'Sheets', granted: true, enabled: false},
            {id: 'slides', label: 'Slides', granted: false, enabled: false},
          ],
        },
        {
          id: 'gws_2',
          email: 'bob@example.com',
          services: [
            {id: 'gmail', label: 'Gmail', granted: true, enabled: true},
            {id: 'calendar', label: '日历', granted: true, enabled: true},
            {id: 'docs', label: 'Docs', granted: true, enabled: true},
            {id: 'sheets', label: 'Sheets', granted: true, enabled: true},
            {id: 'slides', label: 'Slides', granted: true, enabled: true},
          ],
        },
      ],
    },
    onStartGoogleMcpAuth: opts => authCalls.push(opts),
    onToggleGoogleMcpService: (...args) => toggleCalls.push(args),
    onDisconnectGoogleMcpAccount: id => disconnectCalls.push(id),
  }));
  const multiText = allText(multiTree);
  assert.doesNotMatch(multiText, /已启用 0\/3/);
  assert.doesNotMatch(multiText, /启用只读来源/);
  assert.match(multiText, /alice@example\.com/);
  assert.match(multiText, /bob@example\.com/);
  const addBtn = findAll(multiTree, item => item.props['data-muse-google-mcp-connect'])[0];
  assert.match(allText(addBtn), /\+ 添加账号/);
  addBtn.props.onClick();
  assert.deepEqual(authCalls[1], {addAccount: true});

  const sheetsChip = findAll(multiTree, item => item.props['data-muse-google-mcp-service'] === 'gws_1:sheets')[0];
  assert.equal(sheetsChip.props['aria-pressed'], false);
  sheetsChip.props.onClick();
  assert.deepEqual(toggleCalls, [['gws_1', 'sheets', true]]);

  const ungrantedChip = findAll(multiTree, item => item.props['data-muse-google-mcp-service'] === 'gws_1:slides')[0];
  assert.equal(ungrantedChip.props.disabled, true);

  const reauthBtn = findAll(multiTree, item => item.props['data-muse-google-mcp-reauth'] === 'gws_1')[0];
  reauthBtn.props.onClick();
  assert.deepEqual(authCalls[2], {loginHint: 'alice@example.com'});

  const disconnectBtn = findAll(multiTree, item => item.props['data-muse-google-mcp-disconnect'] === 'gws_2')[0];
  disconnectBtn.props.onClick();
  assert.deepEqual(disconnectCalls, ['gws_2']);
});

test('MuseWorkbench renders quiet colophon footer with GitHub, Releases, and Issues links', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
    }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({current: initial}),
    useEffect: () => {},
    useMemo: fn => fn(),
  };
  const expand = node => {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) return node.map(expand).flat(Infinity).filter(x => x !== null);
    if (typeof node.type === 'function') return expand(node.type(node.props));
    return {...node, children: (node.children ?? []).map(expand).flat(Infinity).filter(x => x !== null)};
  };
  const findAll = (tree, pred, acc = []) => {
    if (!tree || typeof tree !== 'object') return acc;
    if (Array.isArray(tree)) { for (const x of tree) findAll(x, pred, acc); return acc; }
    if (pred(tree)) acc.push(tree);
    for (const c of tree.children ?? []) findAll(c, pred, acc);
    return acc;
  };
  const model = buildMuseViewModel({
    activity: {access: {count: 0, workspaces: []}, promises: [], sessions: [], events: []},
    muse: {superagent: {mode: 'standalone', milestones: []}, profile: {traits: [], notes: []}},
  });
  const {MuseWorkbench} = createMuseViews(React);
  const tree = expand(React.createElement(MuseWorkbench, {model, tab: 'today'}));
  const footers = findAll(tree, n => n.type === 'footer' && n.props?.['data-muse-colophon']);
  assert.equal(footers.length, 1);
  const links = findAll(footers[0], n => n.type === 'a');
  assert.deepEqual(
    links.map(a => [a.props.href, a.props.target, a.props.rel]),
    [
      ['https://github.com/oxmumu3/dsh-project-companion', '_blank', 'noopener noreferrer'],
      ['https://github.com/oxmumu3/dsh-project-companion/releases', '_blank', 'noopener noreferrer'],
      ['https://github.com/oxmumu3/dsh-project-companion/issues', '_blank', 'noopener noreferrer'],
    ],
  );
});

test('MuseTodayView and MuseConnectionsView separate transient unavailable from needs_authorization and expose retry + forced reauth', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseTodayView, MuseConnectionsView} = createMuseViews(React);

  const unavailModel = buildMuseViewModel({
    activity: {
      access: {count: 1, workspaces: [{id: 'w1', label: 'Agent'}]},
      promises: [],
      sessions: [],
      events: [],
      sources: [{id: 'dida', state: 'unavailable', code: 'CONTEXT_HTTP_ERROR'}],
    },
    muse: {
      ...v10Snapshot,
      connectors: [
        {id: 'mac_bridge', group: 'mac_base', connected: true, enabled: true, statusText: '已连接'},
        {id: 'workspace_grants', group: 'mac_base', enabled: true, canToggle: true},
        {
          id: 'dida', group: 'external_apps', title: '滴答清单', subtitle: '任务与到期时间 · 上次读取暂不可用（授权仍有效）',
          connected: true, enabled: true, canToggle: true, statusText: '已开启',
          temporarilyUnavailable: true, needsReauth: false, readState: 'unavailable', canRetryRead: true,
        },
      ],
    },
  });

  const actions = [];
  const authCalls = [];
  const todayUnavail = expand(React.createElement(MuseTodayView, {
    model: unavailModel,
    onMuseAct: payload => actions.push(payload),
  }));
  assert.equal(findAll(todayUnavail, n => n.props['data-muse-source-unavailable-banner']).length, 1);
  assert.equal(findAll(todayUnavail, n => n.props['data-muse-source-auth-banner']).length, 0);
  assert.doesNotMatch(allText(todayUnavail), /授权已失效/);
  findAll(todayUnavail, n => n.props['data-muse-sources-refresh'])[0].props.onClick();
  assert.deepEqual(actions, [{action: 'sources_refresh'}]);

  const connUnavail = expand(React.createElement(MuseConnectionsView, {
    model: unavailModel,
    onMuseAct: payload => actions.push(payload),
    onStartConnectorAuth: (...args) => authCalls.push(args),
  }));
  const didaBadge = findAll(connUnavail, n => n.props['data-muse-connector-badge'] === 'dida')[0];
  assert.match(allText(didaBadge), /上次读取失败/);
  assert.equal(findAll(connUnavail, n => n.props['data-muse-connector-problem'] === 'dida').length, 1);
  findAll(connUnavail, n => n.props['data-muse-connector-refresh'] === 'dida')[0].props.onClick();
  findAll(connUnavail, n => n.props['data-muse-connector-reauth'] === 'dida')[0].props.onClick();
  assert.deepEqual(actions[1], {action: 'sources_refresh'});
  assert.deepEqual(authCalls[0], ['dida', {force: true}]);

  const authLostModel = buildMuseViewModel({
    activity: {
      access: {count: 1, workspaces: [{id: 'w1', label: 'Agent'}]},
      promises: [],
      sessions: [],
      events: [],
      sources: [{id: 'dida', state: 'needs_authorization', code: 'CONTEXT_AUTH_REQUIRED'}],
    },
    muse: {
      ...v10Snapshot,
      connectors: [
        {id: 'mac_bridge', group: 'mac_base', connected: true, enabled: true, statusText: '已连接'},
        {id: 'workspace_grants', group: 'mac_base', enabled: true, canToggle: true},
        {
          id: 'dida', group: 'external_apps', title: '滴答清单', subtitle: '任务与到期时间 · 授权已失效，需要重新授权',
          connected: false, enabled: false, canToggle: true, statusText: '待重新授权',
          temporarilyUnavailable: false, needsReauth: true, readState: 'needs_authorization',
        },
      ],
    },
  });
  const todayAuth = expand(React.createElement(MuseTodayView, {model: authLostModel}));
  assert.equal(findAll(todayAuth, n => n.props['data-muse-source-auth-banner']).length, 1);
  assert.equal(findAll(todayAuth, n => n.props['data-muse-source-unavailable-banner']).length, 0);

  const connAuth = expand(React.createElement(MuseConnectionsView, {
    model: authLostModel,
    onMuseAct: payload => actions.push(payload),
    onStartConnectorAuth: (...args) => authCalls.push(args),
  }));
  assert.match(allText(findAll(connAuth, n => n.props['data-muse-connector-badge'] === 'dida')[0]), /待重新授权/);
  findAll(connAuth, n => n.props['data-muse-connector-reauth'] === 'dida')[0].props.onClick();
  findAll(connAuth, n => n.props['data-muse-connector-toggle'] === 'dida')[0].props.onClick();
  assert.deepEqual(authCalls[1], ['dida', {force: true}]);
  assert.deepEqual(actions[2], {action: 'connector_toggle', id: 'dida', enabled: false});
});

test('a confirmed approval moves the same session to running and its receipt opens an IME-safe reply', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const row = {id: 'review', title: '核对修订稿', workspaceTitle: '编辑部', state: 'needs_you',
    needs: {kind: 'approval', id: 'a1', callId: 'c1'}};
  const model = buildMuseViewModel({muse: {dossiers: [row]}});
  const calls = [], opened = [];
  let allow = false;
  const render = (tab = 'threads') => expand(React.createElement(MuseWorkbench, {model, tab,
    onOpenSession: id => opened.push(id),
    onMuseAct: async input => {
      calls.push(input);
      if (input.action === 'session_approve') return allow ? {ok: true} : {ok: false, fallback: 'open_session'};
      return {ok: true, session: {id: row.id, messages: [{role: 'assistant', text: input.text || '修订稿已准备好'}]}};
    },
  }));
  const get = (tree, key, value = row.id) => findAll(tree, item => item.props['data-muse-' + key] === value)[0];
  assert.ok(get(render('today'), 'session-approve'));
  await get(render(), 'session-approve').props.onClick();
  assert.deepEqual(opened, [row.id]);
  assert.ok(get(render(), 'status-group', 'wait'));
  allow = true;
  await get(render(), 'session-approve').props.onClick();
  assert.deepEqual(calls.at(-1), {action: 'session_approve', id: row.id, approvalId: 'a1', callId: 'c1'});
  const running = get(render(), 'status-group', 'run');
  assert.match(allText(running), /核对修订稿/);
  assert.match(allText(running), /工作区 编辑部 · 已允许一次/);
  assert.equal(get(render(), 'status-group', 'wait'), undefined);
  const receipt = get(running, 'approval-receipt');
  assert.equal(allText(receipt), '查看会话 ›');
  await receipt.props.onClick();
  const tray = get(render(), 'session-thread');
  assert.match(allText(tray), /已允许一次 · 事项继续推进/);
  assert.match(allText(findAll(tray, item => item.props.role === 'log')[0]), /修订稿已准备好/);
  const input = get(tray, 'session-reply-input');
  input.props.onChange({target: {value: ' 补上日期 '}});
  let blocked = 0;
  const enter = extra => ({key: 'Enter', preventDefault: () => blocked++, ...extra});
  input.props.onCompositionStart();
  input.props.onKeyDown(enter({}));
  await get(render(), 'session-form').props.onSubmit(enter({}));
  input.props.onCompositionEnd();
  input.props.onKeyDown(enter({nativeEvent: {isComposing: true}}));
  input.props.onKeyDown(enter({keyCode: 229}));
  assert.equal(blocked, 4);
  assert.equal(calls.some(call => call.action === 'session_reply'), false);
  await get(render(), 'session-form').props.onSubmit({preventDefault() {}});
  assert.deepEqual(calls.at(-1), {action: 'session_reply', id: row.id, text: '补上日期'});
  assert.equal(get(render(), 'session-reply-input').props.value, '');
  assert.match(allText(get(render(), 'session-thread')), /补上日期/);
  await get(render(), 'session-toggle').props.onClick();
  assert.equal(get(render(), 'session-thread'), undefined);
  await get(render(), 'approval-receipt').props.onClick();
  assert.equal(calls.filter(call => call.action === 'session_read').length, 1);
});

test('prebake leads the five nonempty status groups and Today offers direct adoption', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const row = {id: 'prep', origin: 'proactive_prebake', artifactKind: 'todo', title: '准备议程', checklist: []};
  const model = buildMuseViewModel({muse: {dossiers: [...v10Snapshot.dossiers, row]}});
  assert.deepEqual(model.statusGroups.map(({id, status, title, items}) => [id, status, title, items.length]), [
    ['prebake', 'prebake', '在办案卷', 1], ['run', 'run', '正在跟进', 1], ['wait', 'wait', '待你拍板', 1],
    ['quiet', 'quiet', '静候续办', 1], ['done', 'done', '已处理', 1],
  ]);
  const calls = [];
  const today = expand(React.createElement(MuseWorkbench, {model, onMuseAct: input => calls.push(input)}));
  assert.match(allText(findAll(today, n => n.props['data-muse-session-open'] === row.id)[0]), /查看步骤 ›/);
  findAll(today, n => n.props['data-muse-focus-adopt'] === row.id)[0].props.onClick();
  assert.deepEqual(calls, [{action: 'dossier_act', id: row.id, operation: 'adopt_prebake'}]);
});

test('Today keeps the adoption undo visible above the scroll area and opens native approval fallback', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const row = {id: 'prepare', title: '准备提案', state: 'needs_you', origin: 'proactive_prebake', artifactKind: 'todo',
    needs: {kind: 'approval', id: 'a1', callId: 'c1'}};
  const model = buildMuseViewModel({muse: {dossiers: [row]}});
  const opened = [];
  const tree = expand(React.createElement(MuseWorkbench, {model,
    undoBanner: {kind: 'dossier', token: 'one', message: '已采纳预办，转入在办。'},
    onMuseAct: () => ({ok: false, fallback: 'open_session'}), onOpenSession: id => opened.push(id),
  }));
  const bar = node => node.props['data-muse-undo-bar'];
  assert.equal(findAll(tree, bar).length, 1);
  assert.equal(findAll(findAll(tree, node => node.type === 'main')[0], bar).length, 0);
  assert.ok(findAll(tree, n => n.props['data-muse-focus-adopt'] === row.id)[0]);
  await findAll(tree, n => n.props['data-muse-session-approve'] === row.id)[0].props.onClick();
  assert.deepEqual(opened, [row.id]);
});

test('V3.2 projects microCards with Semver badge split, Stage 4 timed/untimed agenda, and bidirectional circular focus rail', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);

  const model = buildMuseViewModel({
    muse: {
      microCards: [
        {
          id: 'dsh-ecosystem-radar',
          title: 'DSH 插件生态动态',
          status: 'active',
          overview: {
            figures: [
              {label: '最新发布 · 12/05', value: '0.2.3-alpha.4', note: '默认安装版 0.2.2-rc.5'},
              {label: '目录收录', value: '14,730', unit: '款', note: '近 7 日 +1,157'},
            ],
          },
          sections: [{title: '核心发布', kind: 'source_links', entries: [{kicker: '12/05', title: 'v0.2.3-alpha.4', caption: '最新测试版'}]}],
        },
        {
          id: 'dsh-plugin-daily',
          title: '公开插件下载与 Star 日报',
          status: 'active',
          overview: {
            figures: [
              {label: '累计下载', value: '41,155', note: 'npm +1,390'},
              {label: '总 Star', value: '45', note: '净增待核'},
            ],
          },
        },
      ],
      reminders: [
        {id: 'rem-timed', text: '下午 3 点同步进展', timeLabel: '15:00', done: false},
        {id: 'rem-untimed-1', text: '补写公众号复盘', timeLabel: '待定', done: false},
        {id: 'rem-untimed-2', text: '整理工作区清单', timeLabel: '随时', done: false},
      ],
      dossiers: [
        {id: 'prep-1', origin: 'proactive_prebake', artifactKind: 'todo', title: '起草上线复盘提纲', checklist: []},
      ],
    },
  });

  assert.equal(model.microCards.length, 2);
  assert.equal(model.microCards[0].figures[0].mainValue, '0.2.3');
  assert.equal(model.microCards[0].figures[0].badgeValue, 'alpha.4');
  assert.equal(model.focusDeck.length >= 3, true);
  assert.equal(model.stage4Agenda.timed.length, 1);
  assert.equal(model.stage4Agenda.untimed.length, 2);

  const calls = [];
  let tree = expand(React.createElement(MuseWorkbench, {model, onMuseAct: input => calls.push(input)}));
  const semverPills = findAll(tree, n => hasClass(n, 'muse-semver-pill'));
  assert.equal(semverPills.some(n => allText(n).trim() === 'alpha.4'), true);

  const untimedHead = findAll(tree, n => hasClass(n, 'muse-agenda-subhead'))[0];
  const untimedSection = findAll(tree, n => hasClass(n, 'muse-day-grid') && hasClass(n, 'is-untimed'))[0];
  assert.ok(untimedHead && untimedSection);
  assert.match(allText(untimedHead), /随手办/);
  assert.doesNotMatch(allText(untimedSection), /待定|随时/);

  // Desktop focus carousel uses peeking cards + bottom pager dots (no top ‹/› arrow buttons).
  const arrowNodes = findAll(tree, n =>
    n.props?.['data-muse-rail-prev']
    || n.props?.['data-muse-rail-next']
    || hasClass(n, 'muse-rail-nav')
    || hasClass(n, 'muse-rail-arrow')
  );
  assert.equal(arrowNodes.length, 0);
  const pager = findAll(tree, n => hasClass(n, 'muse-rail-pager'))[0];
  assert.ok(pager);
  const pagerDots = findAll(pager, n => n.type === 'button');
  assert.equal(pagerDots.length, model.focusDeck.length);
  pagerDots.at(-1).props.onClick();
  const leftPeekSlot = findAll(tree, n => hasClass(n, 'muse-card-slot') && hasClass(n, 'is-peek'))[0];
  assert.ok(leftPeekSlot);
  leftPeekSlot.props.onClick({preventDefault() {}, stopPropagation() {}});
  const css = await fs.readFile(new URL('../client/muse/muse.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.muse-rail-(nav|arrow)/);
  assert.match(css, /\.muse-card-slot\.is-peek\s*>\s*\*\s*\{[^}]*pointer-events:\s*none/);
  await findAll(tree, n => n.props?.['data-muse-micro-refresh'] === 'dsh-ecosystem-radar')[0].props.onClick();
  assert.deepEqual(calls.at(-1), {action: 'micro_card_act', id: 'dsh-ecosystem-radar', operation: 'refresh'});
});

test('threads ledger keeps uniform Regular editorial serif titles and category-header-only dividers', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const model = buildMuseViewModel({
    muse: {
      dossiers: [
        {id: 'd1', title: '12-04 林峰：DeepSeek生态产品经', workspaceTitle: 'Agent', state: 'run', whyHere: '先拆两件事'},
        {id: 'd2', title: '询问插件来源及移除方法？', workspaceTitle: 'Agent', state: 'run', whyHere: '已帮你关掉'},
        {id: 'd3', title: '起草上线复盘文章提纲，并补充跨端联调体验说明', workspaceTitle: 'writing system', state: 'needs_you', whyHere: '可直接验收'},
      ],
    },
  });
  const tree = expand(React.createElement(MuseWorkbench, {model, tab: 'threads'}));
  const titles = findAll(tree, n => hasClass(n, 'muse-thread-title'));
  assert.equal(titles.length, 3);
  for (const titleNode of titles) {
    assert.equal(titleNode.props.className, 'muse-thread-title');
  }
  const css = await fs.readFile(new URL('../client/muse/muse.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.is-conversational/);
  assert.match(css, /\.muse-session-group\s*>\s*:is\(h2,\s*h3\)\s*\{[^}]*border-bottom:\s*1px solid var\(--dot-line\)/);
  assert.match(css, /\.muse-session-row\s*\{[^}]*border-bottom:\s*0/);
});

test('one composer per active thread, separate drafts and local receipts on late completion', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React, expand} = runtime();
  const {MuseWorkbench} = createMuseViews(React);
  const model = buildMuseViewModel({muse: {dossiers: [
    {id:'a', title:'甲', state:'doing'}, {id:'b', title:'乙', state:'doing'},
  ]}});
  let resolveReply;
  const pending = new Promise(resolve => { resolveReply = resolve; });
  const render = (tab = 'threads', extra = {}) => expand(React.createElement(MuseWorkbench, {
    model, tab, capsuleDraft: '主对话草稿',
    onMuseAct: payload => payload.action === 'session_reply' ? pending : {ok:true,session:{id:payload.id,messages:[]}},
    ...extra,
  }));
  const get = (key, id) => findAll(render(), n => n.props['data-muse-' + key] === id)[0];
  const expandItem = id => get('session-toggle', id).props.onClick();
  const write = (id, value) => get('session-reply-input', id).props.onChange({target:{value}});
  await expandItem('a');
  assert.equal(get('capsule-input', true), undefined);
  write('a', '甲的修改');
  const send = get('session-form','a').props.onSubmit({preventDefault() {}});
  await expandItem('b');
  write('b', '乙的修改');
  resolveReply({ok:true, reply:'甲已更新',session:{id:'a',messages:[]}});
  await send;
  assert.doesNotMatch(allText(render()), /甲已更新/);
  assert.equal(get('session-reply-input','b').props.value, '乙的修改');
  await expandItem('a');
  assert.match(allText(render()), /甲已更新/);
  assert.equal(get('session-reply-input','a').props.value, '');
  await expandItem('b');
  assert.equal(get('session-reply-input','b').props.value, '乙的修改');
  await expandItem('b');
  assert.equal(get('capsule-input',true).props.value,'主对话草稿');
  assert.equal(findAll(render('today',{conversationOpen:true,renderConversation:()=>React.createElement('input', {'data-native':true})}), n=>n.type==='input').length,1);
});

test('only completed answers with no outstanding work move to history, without marking them handled', () => {
  const answer = {state:'done',status:'quiet',summary:'回答完成',artifactKind:'none',historyOnly:true};
  const model = buildMuseViewModel({muse:{dossiers:[
    {id:'answered',...answer},
    {id:'live',...answer,state:'doing'},
    {id:'doc',...answer,artifactKind:'doc'},
    {id:'todo',...answer,checklist:[{checked:false}]},
    {id:'approval',...answer,pendingApproval:{id:'approval'}},
    {id:'unknown',state:'done',status:'quiet'},
  ]}});
  assert.deepEqual(model.archivedSessions.map(row=>row.id), ['answered']);
  assert.equal(model.archivedSessions[0].archived, false);
  assert.equal(model.carouselCards.length,5);
  assert.ok(model.carouselCards.every(row=>row.id!=='answered'));
});

test('Today opens the same in-progress item, and its failed draft survives switching tabs and returning from native', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const model = buildMuseViewModel({muse:{dossiers:[{id:'work',title:'核对步骤',state:'doing'}]}});
  const threadCache = {selected:null,drafts:{}};
  const opened = [];
  let tab = 'today';
  const mount = () => {
    const {React,expand} = runtime();
    const {MuseWorkbench} = createMuseViews(React);
    const render = () => expand(React.createElement(MuseWorkbench, {
      model, tab, threadCache, onTab:next=>{tab=next;}, onOpenSession:id=>opened.push(id),
      onMuseAct: async()=>({ok:false,error:'尚未送达'}),
    }));
    return key => findAll(render(),n=>n.props['data-muse-'+key])[0];
  };
  const get = mount();
  get('session-open').props.onClick();
  assert.equal(tab,'threads');
  assert.deepEqual(opened,[]);
  get('session-reply-input').props.onChange({target:{value:'把日期改到周五'}});
  await get('session-form').props.onSubmit({preventDefault(){}});
  assert.match(allText(get('session-thread')),/尚未送达/);
  tab = 'today';
  assert.ok(get('capsule-input'));
  tab = 'threads';
  get('session-open').props.onClick();
  assert.deepEqual(opened,['work']);
  assert.equal(mount()('session-reply-input').props.value,'把日期改到周五');
});

test('the main capsule submits once and preserves its original draft if the host rejects it', async t => {
  const {createMuseViews} = await loadMuseViews(t);
  const {React,expand}=runtime();
  const {MuseCapsule}=createMuseViews(React);
  const edits=[], sent=[];
  const tree = expand(React.createElement(MuseCapsule, {
    draft:'不要丢失', onDraft:text=>edits.push(text), onSendChat:async text=>{sent.push(text);return {ok:false};},
  }));
  const input=findAll(tree,n=>n.props['data-muse-capsule-input'])[0];
  const enter={key:'Enter',preventDefault(){}};
  input.props.onKeyDown(enter);
  input.props.onKeyDown(enter);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent,['不要丢失']);
  assert.deepEqual(edits,[]);
});
