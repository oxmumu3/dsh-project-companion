import fs from 'node:fs';
import path from 'node:path';

const internalLabels = [
  ['电脑' + '同源', '工作区'],
  ['电脑' + '原有', '已有事项'],
  ['主会话' + '新建', '新事项'],
];
const outputBoundaries = internalLabels.map(([label]) => label);

export function readDeepSeekApiKey(dshHome) {
  const fromEnv = process.env.DEEPSEEK_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (!dshHome) return null;
  try {
    const raw = fs.readFileSync(path.join(dshHome, '.credentials.yaml'), 'utf8');
    return raw.match(/DEEPSEEK_API_KEY\s*:\s*['"]?([a-zA-Z0-9_-]{12,})['"]?/)?.[1] ?? null;
  } catch {
    return null;
  }
}

function redactMobileOutput(text) {
  let output = String(text ?? '');
  for (const [label, replacement] of internalLabels) output = output.replaceAll(label, replacement);
  return output;
}

export function stripForbiddenTerms(text) {
  return redactMobileOutput(text).trim();
}

export function stripForbiddenMarkdown(text) {
  return redactMobileOutput(text);
}

export function createMobileTextStream(onToken) {
  let buffered = '';
  let output = '';

  async function write(delta, flush = false) {
    buffered += delta;
    let boundary = buffered.length;
    if (!flush) {
      // Hold the tail of a split internal label until it can be rewritten.
      for (const prefix of outputBoundaries) {
        for (let size = 1; size < prefix.length && size <= buffered.length; size++) {
          if (buffered.endsWith(prefix.slice(0, size))) boundary = Math.min(boundary, buffered.length - size);
        }
      }
    }
    const deltaOutput = redactMobileOutput(buffered.slice(0, boundary));
    buffered = buffered.slice(boundary);
    if (deltaOutput) {
      output += deltaOutput;
      await onToken(deltaOutput);
    }
    return output;
  }

  return { write, finish: () => write('', true) };
}

export const REASONING_EFFORT_LADDER = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * Clamps a requested reasoning effort against a model's supported set.
 * - Preserves explicit `none` whenever supported (never omits it to default-high).
 * - Breaks equal-distance ties downward (e.g. unsupported `medium` clamps to `low`, not `high`).
 */
export function clampReasoningEffort(requested, supportedEfforts = null, { fallback = 'low' } = {}) {
  const norm = (val) => {
    const raw = String(val ?? '').trim().toLowerCase();
    if (!raw || raw === 'auto') return '';
    if (raw === 'off' || raw === 'disabled') return 'none';
    return REASONING_EFFORT_LADDER.includes(raw) ? raw : '';
  };
  const req = norm(requested);
  const supported = Array.isArray(supportedEfforts)
    ? [...new Set(supportedEfforts.map(norm).filter(Boolean))]
    : [];
  if (supported.length === 0) {
    return req || norm(fallback) || 'low';
  }
  const target = req || norm(fallback) || 'low';
  if (supported.includes(target)) {
    return target;
  }
  const targetIdx = REASONING_EFFORT_LADDER.indexOf(target);
  let best = supported[0];
  let bestDist = Infinity;
  let bestIdx = REASONING_EFFORT_LADDER.indexOf(best);
  for (const candidate of supported) {
    const idx = REASONING_EFFORT_LADDER.indexOf(candidate);
    const dist = Math.abs(idx - targetIdx);
    if (dist < bestDist || (dist === bestDist && idx < bestIdx)) {
      best = candidate;
      bestDist = dist;
      bestIdx = idx;
    }
  }
  return best;
}

let utilityModelProvider = null;

/**
 * Registers an optional lightweight utility-model provider (e.g. future on-device Apple Foundation Models).
 * Provider contract: `{ id: string, run: async ({ kind, text, maxChars }) => string | null }`.
 */
export function registerUtilityModelProvider(provider) {
  if (provider === null) {
    utilityModelProvider = null;
    return;
  }
  if (!provider || typeof provider.run !== 'function' || !provider.id) {
    throw new Error('Utility model provider requires { id, run }');
  }
  utilityModelProvider = provider;
}

export function getUtilityModelProviderId() {
  return utilityModelProvider?.id || 'local-deterministic';
}

export async function runUtilityTask({ kind = 'summarize', text = '', maxChars = 160, fallback = null } = {}) {
  const clean = stripForbiddenTerms(text);
  const runFallback = () => {
    if (typeof fallback === 'function') return stripForbiddenTerms(fallback(clean)).slice(0, maxChars);
    return clean.replace(/\s+/gu, ' ').slice(0, maxChars);
  };
  if (!utilityModelProvider) {
    return { ok: true, providerId: 'local-deterministic', text: runFallback() };
  }
  try {
    const res = await utilityModelProvider.run({ kind, text: clean, maxChars });
    const out = stripForbiddenTerms(res);
    if (out) return { ok: true, providerId: utilityModelProvider.id, text: out.slice(0, maxChars) };
  } catch {
    // Fall back deterministically so utility tasks never block core flows.
  }
  return { ok: true, providerId: 'local-deterministic', text: runFallback(), fellBack: true };
}

export async function streamModelStep({
  apiKey,
  messages,
  tools,
  maxTokens,
  onToken = async () => {}, onUsage,
  fetchImpl = globalThis.fetch,
}) {
  const response = await fetchImpl('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: onUsage?'deepseek-flash':'deepseek-chat',
      stream: true,
      ...(onUsage?{stream_options:{include_usage:true}}:{}),
      max_tokens: maxTokens,
      tool_choice: 'auto',
      tools,
      messages,
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) throw new Error(`Model request failed (${response.status})`);

  if (!response.body?.[Symbol.asyncIterator] || response.headers?.get('content-type')?.includes('application/json')) {
    const { choices, usage } = await response.json();
    if(usage)onUsage?.(usage);
    const choice = choices?.[0];
    if (!choice?.message) throw new Error('Model response is missing a message');
    return { ...choice.message, finishReason: choice.finish_reason };
  }

  const decoder = new TextDecoder();
  const calls = new Map();
  let buffered = '';
  let content = '';
  let finishReason;
  let done = false;

  async function consume(line) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      done = true;
      return;
    }
    if (!data) return;
    const frame = JSON.parse(data);
    if(frame.usage)onUsage?.(frame.usage);
    if (frame.error) throw new Error('Model returned a stream error');
    const choice = frame.choices?.[0];
    if (!choice) return;
    finishReason = choice.finish_reason ?? finishReason;
    const delta = choice.delta;
    if (typeof delta?.content === 'string' && delta.content) {
      content += delta.content;
      await onToken(delta.content);
    }
    for (const fragment of delta?.tool_calls ?? []) {
      const index = fragment.index ?? 0;
      const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (fragment.id) call.id = fragment.id;
      call.function.name += fragment.function?.name ?? '';
      call.function.arguments += fragment.function?.arguments ?? '';
      calls.set(index, call);
    }
  }

  for await (const chunk of response.body) {
    buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop();
    for (const line of lines) {
      await consume(line);
      if (done) break;
    }
    if (done) break;
  }
  if (!done) await consume(buffered + decoder.decode());
  if (!done && !finishReason) throw new Error('Model stream ended before a complete response');
  return {
    content,
    tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call),
    finishReason,
  };
}
