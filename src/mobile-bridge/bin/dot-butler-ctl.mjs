#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function defaultStateDir() {
  if (process.env.DOT_BRIDGE_STATE_DIR?.trim()) return path.resolve(process.env.DOT_BRIDGE_STATE_DIR);
  if (process.env.DOT_MOBILE_STATE_DIR?.trim()) return path.resolve(process.env.DOT_MOBILE_STATE_DIR);
  const dshHome = process.env.DSH_HOME?.trim()
    || process.env.DOT_MOBILE_DSH_HOME?.trim()
    || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'dot-mobile-bridge');
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveEndpoint(stateDir) {
  const cfg = readJson(path.join(stateDir, 'config.json'));
  const token = process.env.DOT_BRIDGE_TOKEN?.trim() || cfg?.bearerToken;
  if (!token || typeof token !== 'string') {
    throw new Error(`Missing bridge credentials in ${stateDir}`);
  }
  let port = Number(process.env.DOT_BRIDGE_PORT || 0);
  if (!port) {
    const endpoint = readJson(path.join(stateDir, 'butler-endpoint.json'));
    if (endpoint && Number.isInteger(endpoint.port) && endpoint.port > 0) {
      let alive = false;
      try {
        if (Number.isInteger(endpoint.pid) && endpoint.pid > 0) {
          process.kill(endpoint.pid, 0);
          alive = true;
        }
      } catch {
        alive = false;
      }
      if (alive || !cfg?.port) port = endpoint.port;
    }
  }
  if (!port) port = Number(process.env.DOT_MOBILE_PORT || cfg?.port || 58471);
  return { port, token };
}

function parseCli(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const stripped = arg.slice(2);
    const eq = stripped.indexOf('=');
    if (eq >= 0) {
      flags[stripped.slice(0, eq)] = stripped.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[stripped] = next;
        i += 1;
      } else {
        flags[stripped] = true;
      }
    }
  }
  return { positionals, flags };
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function toBool(value, fallback = undefined) {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

const CONFIRM_KIND_MAP = {
  email_draft: 'gmail_draft',
  gmail_draft: 'gmail_draft',
  calendar_create: 'ios_calendar_event',
  ios_calendar_event: 'ios_calendar_event',
  reminder_create: 'ios_reminder',
  ios_reminder: 'ios_reminder',
  alarm_create: 'ios_alarm',
  ios_alarm: 'ios_alarm',
  shortcut_run: 'ios_shortcut',
  ios_shortcut: 'ios_shortcut',
  combo_plan: 'ios_combo',
  ios_combo: 'ios_combo',
  vault_http: 'ios_vault_http',
  ios_vault_http: 'ios_vault_http',
  vault_mcp: 'ios_vault_mcp',
  ios_vault_mcp: 'ios_vault_mcp',
  browser_action: 'ios_browser_action',
  ios_browser_action: 'ios_browser_action',
  wechat_ping: 'wechat_send',
  wechat_send: 'wechat_send',
  custom: 'superagent_dispatch',
  superagent_dispatch: 'superagent_dispatch',
  desktop_agent_run: 'superagent_dispatch',
};

function buildPayload(positionals, flags) {
  const domain = positionals[0];
  const sub = positionals[1];
  if (!domain) throw new Error('Usage: dot-butler-ctl <status|reminder|memory|routine|confirm|suggest-followup|delegate|dossier|doc|search|wiki|track|respond|verify-brief|worker|device|library|ledger|peer> ...');

  if (domain === 'status') {
    return { tool: 'status', args: {} };
  }

  if (domain === 'ledger') {
    return {
      tool: 'ledger',
      args: {
        ...(flags.days ? { windowDays: Number(flags.days) } : {}),
      },
    };
  }

  if (domain === 'reminder') {
    const rawSub = sub || flags.action || 'list';
    const action = rawSub === 'edit' ? 'update' : rawSub;
    const dueTs = flags['due-timestamp'] !== undefined ? Number(flags['due-timestamp']) : undefined;
    return {
      tool: 'reminder',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...((flags.title || flags.text) ? { text: String(flags.title || flags.text) } : {}),
        ...(flags.note !== undefined ? { timeLabel: String(flags.note) } : {}),
        ...(flags.time !== undefined ? { timeLabel: String(flags.time) } : {}),
        ...(Number.isFinite(dueTs) ? { dueTimestamp: dueTs } : {}),
        ...(flags['clear-due'] !== undefined ? { clearDueDate: toBool(flags['clear-due']) } : {}),
        ...(flags.reason ? { reason: String(flags.reason) } : {}),
        ...(flags['include-history'] !== undefined ? { includeHistory: toBool(flags['include-history']) } : {}),
        ...(flags.done !== undefined ? { done: toBool(flags.done) } : {}),
      },
    };
  }

  if (domain === 'memory') {
    const action = sub || flags.action || 'list';
    return {
      tool: 'memory',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.bucket ? { bucket: String(flags.bucket) } : {}),
        ...(flags.text ? { text: String(flags.text) } : {}),
        ...(flags.quote ? { quote: String(flags.quote) } : {}),
        ...(flags['correction-scope'] ? { boundaryCorrection: true, correctionScope: String(flags['correction-scope']) } : {}),
        ...(flags.topic ? { topic: String(flags.topic) } : {}),
        ...(flags['quiet-start'] ? { quietStart: String(flags['quiet-start']) } : {}),
        ...(flags['quiet-end'] ? { quietEnd: String(flags['quiet-end']) } : {}),
      },
    };
  }

  if (domain === 'routine') {
    const action = sub || flags.action || 'list';
    if (action === 'scratch-get' || action === 'scratch_get') {
      return { tool: 'routine', args: { action: 'scratch_get', ...(flags.id ? { id: String(flags.id) } : {}) } };
    }
    if (action === 'scratch-set' || action === 'scratch_set') {
      const scratch = flags['text-stdin'] ? readStdin() : String(flags.text ?? flags.scratch ?? '');
      return {
        tool: 'routine',
        args: {
          action: 'scratch_set',
          ...(flags.id ? { id: String(flags.id) } : {}),
          scratch,
        },
      };
    }
    const mappedAction = action === 'upsert' ? 'add' : action;
    return {
      tool: 'routine',
      args: {
        action: mappedAction,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...((flags.prompt || flags.instruction) ? { instruction: String(flags.prompt || flags.instruction) } : {}),
        ...(flags.cadence ? { cadence: String(flags.cadence) } : {}),
        ...(flags.time ? { timeOfDay: String(flags.time) } : {}),
        ...(flags['time-zone'] !== undefined ? { timeZone: String(flags['time-zone']) } : {}),
        ...(flags.weekday ? { weekday: Number(flags.weekday) } : {}),
        ...(flags.enabled !== undefined ? { active: toBool(flags.enabled) } : {}),
        ...(['silent', 'dot', 'wechat'].includes(flags.delivery)
          ? { silent: flags.delivery === 'silent', notifyWeChat: flags.delivery === 'wechat' &&
              (flags['notify-wechat'] === undefined || toBool(flags['notify-wechat'])) }
          : flags['notify-wechat'] !== undefined ? { notifyWeChat: toBool(flags['notify-wechat']) } : {}),
        ...(flags['skip-if-scratch-empty'] !== undefined ? { skipIfScratchEmpty: toBool(flags['skip-if-scratch-empty']) } : {}),
        ...(flags.scratch !== undefined ? { scratch: String(flags.scratch) } : {}),
      },
    };
  }

  if (domain === 'confirm') {
    const kind = String(flags.kind || 'custom');
    const actionType = CONFIRM_KIND_MAP[kind];
    if (!actionType) throw new Error(`Unsupported confirm --kind: ${kind}`);
    const body = flags['body-stdin'] ? readStdin() : (flags.body ?? '');
    const stepsJson = flags['steps-stdin'] ? readStdin() : (flags['steps-json'] ?? null);
    const argsJsonFlag = flags['args-stdin'] ? readStdin() : (flags['args-json'] ?? null);
    const resumeContext = (flags['resume-session'] || flags['resume-prompt'])
      ? {
          ...(flags['resume-session'] ? { sessionId: String(flags['resume-session']) } : {}),
          ...(flags['resume-prompt'] ? { nextPrompt: String(flags['resume-prompt']) } : {}),
          ...(flags['resume-label'] ? { checkpointLabel: String(flags['resume-label']) } : {}),
        }
      : undefined;
    return {
      tool: 'confirm',
      args: {
        actionType,
        title: String(flags.title || '待确认动作'),
        ...(flags.account ? { account: String(flags.account) } : {}),
        ...((flags.recipient || flags.to) ? { to: String(flags.recipient || flags.to) } : {}),
        ...(flags.cc ? { cc: String(flags.cc) } : {}),
        ...(flags.subject ? { subject: String(flags.subject) } : {}),
        ...((flags.start || flags['start-iso']) ? { startIso: String(flags.start || flags['start-iso']) } : {}),
        ...((flags.end || flags['end-iso']) ? { endIso: String(flags.end || flags['end-iso']) } : {}),
        ...((flags['fire-iso'] || flags.fire) ? { fireIso: String(flags['fire-iso'] || flags.fire) } : {}),
        ...(flags['duration-seconds'] ? { durationSeconds: String(flags['duration-seconds']) } : {}),
        ...(flags.due ? { dueIso: String(flags.due) } : {}),
        ...(flags.location ? { location: String(flags.location) } : {}),
        ...(flags.workspace ? { workspaceTitle: String(flags.workspace) } : {}),
        ...(flags.instructions ? { instructions: String(flags.instructions) } : {}),
        ...(flags['shortcut-name'] ? { shortcutName: String(flags['shortcut-name']) } : {}),
        ...(flags['shortcut-input'] ? { shortcutInput: String(flags['shortcut-input']) } : {}),
        ...(flags['recipe-id'] ? { recipeId: String(flags['recipe-id']) } : {}),
        ...(flags['secret-ref'] ? { secretRef: String(flags['secret-ref']) } : {}),
        ...(flags.method ? { method: String(flags.method) } : {}),
        ...(flags.url ? { url: String(flags.url) } : {}),
        ...(flags['content-type'] ? { contentType: String(flags['content-type']) } : {}),
        ...(flags['headers-json'] ? { headersJson: String(flags['headers-json']) } : {}),
        ...(flags['tool-name'] ? { toolName: String(flags['tool-name']) } : {}),
        ...(flags['browser-op'] ? { browserOp: String(flags['browser-op']) } : {}),
        ...(flags['snapshot-id'] ? { snapshotId: String(flags['snapshot-id']) } : {}),
        ...(flags.index !== undefined ? { index: String(flags.index) } : {}),
        ...(flags.text !== undefined ? { text: String(flags.text) } : {}),
        ...(flags['press-enter'] !== undefined ? { pressEnter: toBool(flags['press-enter'], false) } : {}),
        ...(argsJsonFlag ? { argsJson: String(argsJsonFlag) } : {}),
        ...(stepsJson ? { comboStepsJson: String(stepsJson) } : {}),
        ...(body ? { body: String(body) } : {}),
        ...((flags['wake-id'] || process.env.DOT_CHIEF_WAKE_ID)
          ? { wakeId: String(flags['wake-id'] || process.env.DOT_CHIEF_WAKE_ID).trim() }
          : {}),
        ...(resumeContext ? { resumeContext } : {}),
      },
    };
  }

  if (domain === 'suggest-followup' || domain === 'suggest_followup') {
    const kind = String(flags.kind || 'reminder').trim().toLowerCase() === 'routine' ? 'routine' : 'reminder';
    const title = String(flags.title || flags.text || '').trim();
    if (!title) throw new Error('suggest-followup requires --title "<建议事项>"');
    return {
      tool: 'suggest_followup',
      args: {
        kind,
        title,
        ...(flags.schedule || flags.time || flags.note ? { schedule: String(flags.schedule || flags.time || flags.note) } : {}),
        ...(flags.cadence ? { cadence: String(flags.cadence) } : {}),
        ...(flags.reason ? { reason: String(flags.reason) } : {}),
        ...(flags.prompt || flags.instruction ? { instruction: String(flags.prompt || flags.instruction) } : {}),
      },
    };
  }

  if (domain === 'delegate') {
    if (sub === 'list') return { tool: 'delegate', args: { action: 'list' } };
    const prompt = flags['prompt-stdin'] ? readStdin() : (flags.prompt || '');
    const rawPreset = String(flags.preset ?? flags.mode ?? '').trim().toLowerCase();
    const agentPreset = rawPreset === 'cordis' || rawPreset === 'creator'
      ? 'cordis'
      : (rawPreset === 'standard' ? 'standard' : undefined);
    return {
      tool: 'delegate',
      args: {
        action: flags.action || 'create',
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(prompt ? { prompt: String(prompt) } : {}),
        ...(flags.workspace ? { workspace: String(flags.workspace) } : {}),
        ...(flags['session-id'] ? { sessionId: String(flags['session-id']) } : {}),
        ...(agentPreset ? { agentPreset } : {}),
        ...(flags.target ? { target: String(flags.target) } : {}),
        ...(flags['peer-id'] ? { peerId: String(flags['peer-id']) } : {}),
        ...(flags['require-peer'] !== undefined ? { requirePeerLocal: toBool(flags['require-peer'], false) } : {}),
      },
    };
  }

  if (domain === 'dossier') {
    const rawSub = sub || flags.action || 'list';
    const action = rawSub === 'archive' ? 'complete' : rawSub;
    return {
      tool: 'dossier',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags['include-archived'] !== undefined ? { includeArchived: toBool(flags['include-archived'], false) } : {}),
      },
    };
  }

  if (domain === 'doc') {
    const markdown = flags['markdown-stdin'] ? readStdin() : (flags.markdown || '');
    return {
      tool: 'doc',
      args: {
        title: String(flags.title || '交付文稿'),
        markdown: String(markdown),
        ...(flags.summary ? { summary: String(flags.summary) } : {}),
        ...(flags.workspace ? { workspaceTitle: String(flags.workspace) } : {}),
      },
    };
  }

  if (domain === 'search') {
    const rawAlts = flags.alternates ? String(flags.alternates) : '';
    const alternates = rawAlts
      ? rawAlts.split(/[|,，]/u).map((item) => item.trim()).filter(Boolean).slice(0, 6)
      : [];
    return {
      tool: 'search',
      args: {
        query: String(flags.query || sub || ''),
        ...(alternates.length ? { alternates } : {}),
        ...(flags.workspace ? { workspace: String(flags.workspace) } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
      },
    };
  }

  if (domain === 'wiki') {
    const rawSub = sub || flags.action || 'list';
    const action = rawSub === 'archive-dormant' ? 'archive_dormant' : rawSub;
    if (action === 'upsert') {
      const rawJson = flags['json-stdin'] ? readStdin() : String(flags.json || '');
      let payload = {};
      try {
        payload = rawJson ? JSON.parse(rawJson) : {};
      } catch {
        throw new Error('wiki upsert requires valid JSON via --json or --json-stdin');
      }
      return { tool: 'wiki', args: { action: 'upsert', payload } };
    }
    return {
      tool: 'wiki',
      args: {
        action,
        ...(flags.key ? { key: String(flags.key) } : {}),
        ...(flags.type ? { type: String(flags.type) } : {}),
        ...(flags.slug ? { slug: String(flags.slug) } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
        ...(flags['max-idle-days'] ? { maxIdleDays: Number(flags['max-idle-days']) } : {}),
      },
    };
  }

  if (domain === 'respond') {
    if (flags['items-stdin']) {
      const items = JSON.parse(readStdin());
      if (!Array.isArray(items) || !items.length || items.length > 64) throw new Error('Expected 1–64 independent items');
      return {tool:'respond', args:{ action:'notify', items, wakeId: String(flags['wake-id'] || process.env.DOT_CHIEF_WAKE_ID || '').trim() }};
    }
    const isSilent = toBool(flags.silent, false) === true;
    const body = flags['body-stdin'] ? readStdin() : (flags.body ?? flags.text ?? '');
    let quickReplies = [];
    if (flags['quick-replies']) {
      try {
        const parsed = JSON.parse(String(flags['quick-replies']));
        if (Array.isArray(parsed)) quickReplies = parsed;
      } catch {
        quickReplies = String(flags['quick-replies']).split(/[|,，]/u).map((s) => s.trim()).filter(Boolean);
      }
    }
    let notifyItems = [];
    const rawNotify = flags['notify-items'] ?? flags['notify-item'];
    if (rawNotify) {
      notifyItems = String(rawNotify).split(/[,;\s]+/u).map((s) => s.trim()).filter(Boolean);
    }
    return {
      tool: 'respond',
      args: {
        wakeId: String(flags['wake-id'] || process.env.DOT_CHIEF_WAKE_ID || '').trim() || null,
        action: isSilent ? 'silent' : 'notify',
        surface: String(flags.surface || 'card'),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(body ? { text: String(body) } : {}),
        ...(quickReplies.length ? { quickReplies } : {}),
        ...(notifyItems.length ? { notifyItems } : {}),
        ...(flags['close-on-delivery'] !== undefined ? { closeOnDelivery: toBool(flags['close-on-delivery'], false) } : {}),
      },
    };
  }

  if (domain === 'verify-brief' || domain === 'verify_brief') {
    const rawJson = flags['json-stdin'] ? readStdin() : String(flags.json || '');
    let payload = {};
    try {
      payload = rawJson ? JSON.parse(rawJson) : {};
    } catch {
      throw new Error('verify-brief requires valid JSON via --json or --json-stdin');
    }
    return { tool: 'verify_brief', args: { payload } };
  }

  if (domain === 'worker') {
    const action = sub || flags.action || 'status';
    if (action === 'steer') {
      const instruction = flags['instruction-stdin'] ? readStdin() : String(flags.instruction || flags.prompt || '');
      return {
        tool: 'worker',
        args: {
          action: 'steer',
          sessionId: String(flags['session-id'] || flags.id || '').trim(),
          instruction,
        },
      };
    }
    return {
      tool: 'worker',
      args: {
        action: 'status',
        ...(flags['session-id'] || flags.id ? { sessionId: String(flags['session-id'] || flags.id) } : {}),
      },
    };
  }

  if (domain === 'track') {
    const action = sub || flags.action || 'list';
    let followUpPlan;
    if (flags['plan-stdin'] || flags['plan-json']) {
      const rawPlan = flags['plan-stdin'] ? readStdin() : String(flags['plan-json'] || '');
      try {
        followUpPlan = rawPlan.trim() ? JSON.parse(rawPlan) : null;
      } catch {
        throw new Error('track requires valid JSON for --plan-json or --plan-stdin');
      }
    }
    return {
      tool: 'track',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags['expected-revision'] !== undefined ? { expectedRevision: Number(flags['expected-revision']) } : {}),
        ...(flags.key ? { idempotencyKey: String(flags.key) } : {}),
        ...(flags.kind ? { kind: String(flags.kind) } : {}),
        ...(flags.endpoint ? { endpointKind: String(flags.endpoint) } : {}),
        ...((flags.content || flags.text || flags.title) ? { content: String(flags.content || flags.text || flags.title) } : {}),
        ...(flags['due-at'] ? { dueAt: String(flags['due-at']) } : {}),
        ...(flags['due-text'] ? { dueText: String(flags['due-text']) } : {}),
        ...(flags['deadline-changed'] !== undefined ? { deadlineChanged: toBool(flags['deadline-changed'], false) } : {}),
        ...(flags['follow-up-at'] ? { followUpAt: String(flags['follow-up-at']) } : {}),
        ...(flags.quote ? { quote: String(flags.quote) } : {}),
        ...(flags.check ? { followUpInstruction: String(flags.check) } : {}),
        ...(followUpPlan !== undefined ? { followUpPlan } : {}),
        ...(flags.notified ? { notifiedSummary: String(flags.notified) } : {}),
        ...(flags['linked-reminder-id'] ? { linkedReminderId: String(flags['linked-reminder-id']) } : {}),
        ...(flags['source-ref'] ? { sourceRef: String(flags['source-ref']) } : {}),
        ...(flags.note ? { note: String(flags.note) } : {}),
        ...(flags['include-done'] !== undefined ? { includeDone: toBool(flags['include-done'], false) } : {}),
        ...((flags['wake-id'] || process.env.DOT_CHIEF_WAKE_ID)
          ? { wakeId: String(flags['wake-id'] || process.env.DOT_CHIEF_WAKE_ID).trim() }
          : {}),
      },
    };
  }

  if (domain === 'device') {
    const action = sub || flags.action || 'capabilities';
    if (action === 'capabilities' || action === 'list') {
      return { tool: 'device', args: { action: 'capabilities' } };
    }
    if (action === 'call') {
      const toolName = String(flags.tool || positionals[2] || '').trim();
      if (!toolName) throw new Error('device call requires --tool <toolName>');
      let toolArgs = {};
      if (flags['args-stdin'] || flags['args-json']) {
        const rawJson = flags['args-stdin'] ? readStdin() : String(flags['args-json'] || '');
        try {
          toolArgs = rawJson.trim() ? JSON.parse(rawJson) : {};
        } catch {
          throw new Error('device call requires valid JSON for --args-json or --args-stdin');
        }
      }
      return {
        tool: 'device',
        args: {
          action: 'call',
          toolName,
          toolArgs,
          ...(flags['timeout-ms'] ? { timeoutMs: Number(flags['timeout-ms']) } : {}),
          ...(flags['operation-id'] ? { operationId: String(flags['operation-id']) } : {}),
          ...(flags['client-id'] ? { clientId: String(flags['client-id']) } : {}),
          ...(toBool(flags.confirmed, false) ? { confirmed: true } : {}),
        },
      };
    }
    throw new Error(`Unknown device subcommand: ${action}`);
  }

  if (domain === 'microcard' || domain === 'microcards') {
    const action = sub || flags.action || 'list';
    if (action === 'propose') {
      const rawJson = flags['json-stdin'] ? readStdin() : String(flags.json || '');
      let payload = {};
      try {
        payload = rawJson.trim() ? JSON.parse(rawJson) : {};
      } catch {
        throw new Error('microcard propose requires valid JSON via --json or --json-stdin');
      }
      return { tool: 'microcard', args: { action: 'propose', payload } };
    }
    return {
      tool: 'microcard',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.live !== undefined ? { live: toBool(flags.live, false) } : {}),
        ...(flags.pinned !== undefined ? { pinned: toBool(flags.pinned, true) } : {}),
      },
    };
  }

  if (domain === 'sp' || domain === 'super-productivity') {
    const action = sub || flags.action || 'today';
    return {
      tool: 'super_productivity',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(flags.notes ? { notes: String(flags.notes) } : {}),
        ...(flags.query ? { query: String(flags.query) } : {}),
        ...(flags['project-id'] ? { projectId: String(flags['project-id']) } : {}),
        ...(flags['tag-id'] ? { tagId: String(flags['tag-id']) } : {}),
        ...(flags['due-day'] ? { dueDay: String(flags['due-day']) } : {}),
        ...(flags['parent-id'] ? { parentId: String(flags['parent-id']) } : {}),
        ...(flags['time-estimate'] ? { timeEstimate: Number(flags['time-estimate']) } : {}),
        ...(flags['include-done'] !== undefined ? { includeDone: toBool(flags['include-done'], false) } : {}),
        ...(flags.done !== undefined ? { done: toBool(flags.done, true) } : {}),
        ...(flags.source ? { source: String(flags.source) } : {}),
      },
    };
  }

  if (domain === 'library') {
    const action = sub || flags.action || 'list';
    return {
      tool: 'library',
      args: {
        action,
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.project ? { project: String(flags.project) } : {}),
        ...(flags.kind ? { kind: String(flags.kind) } : {}),
        ...((flags.query || flags.q) ? { query: String(flags.query || flags.q) } : {}),
        ...(flags.limit ? { limit: Number(flags.limit) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(flags.summary ? { summary: String(flags.summary) } : {}),
        ...(flags.tags ? { tags: String(flags.tags) } : {}),
        ...(flags.pinned !== undefined ? { pinned: toBool(flags.pinned, true) } : {}),
        ...(flags.lock !== undefined ? { projectLocked: toBool(flags.lock, true) } : {}),
      },
    };
  }

  if (domain === 'peer' || domain === 'peers') {
    const action = sub || flags.action || 'list';
    const prompt = flags['prompt-stdin'] ? readStdin() : (flags.prompt || flags.text || '');
    return {
      tool: 'peer',
      args: {
        action,
        ...(flags['peer-id'] || flags.id ? { peerId: String(flags['peer-id'] || flags.id) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(prompt ? { prompt: String(prompt) } : {}),
        ...(flags.workspace ? { workspace: String(flags.workspace) } : {}),
      },
    };
  }

  throw new Error(`Unknown command: ${domain}`);
}

async function main() {
  const { positionals, flags } = parseCli(process.argv.slice(2));
  const payload = buildPayload(positionals, flags);
  const stateDir = defaultStateDir();
  const { port, token } = resolveEndpoint(stateDir);
  const turnId = process.env.DOT_BUTLER_TURN_ID?.trim();
  const res = await fetch(`http://127.0.0.1:${port}/api/butler/tool`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(turnId ? { 'X-Dot-Turn-Id': turnId } : {}),
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { ok: false, error: text || `HTTP ${res.status}` };
  }
  process.stdout.write(JSON.stringify(json, null, 2) + '\n');
  if (!res.ok || json?.ok === false) process.exitCode = 1;
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ok: false, error: err?.message || 'dot-butler-ctl failed' }) + '\n');
  process.exitCode = 1;
});
