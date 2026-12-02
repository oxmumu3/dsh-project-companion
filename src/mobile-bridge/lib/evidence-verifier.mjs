/**
 * Mechanical Evidence & Arithmetic Verifier for DSH.dot high-stakes briefs.
 *
 * Clean-room distillation of OpenClaw's `extensions/deep-research/src/evidence.ts`:
 * - Independent of the LLM's self-assessment: every cited quote must be >=16 non-whitespace
 *   characters and appear verbatim (normalized) inside its recorded source text.
 * - Derived numerical calculations (`sum`, `difference`, `ratio`, `percent-change`) are
 *   deterministically recomputed in JS, checking that both numeric inputs, their unit,
 *   and their `asOf` date occur inside cited quotes and match within 1e-9 tolerance.
 * - Only this renderer emits `[S1]` citation tags; conflicting sources are rendered side-by-side;
 *   missing evidence is rendered explicitly under `## 未核实 / 空白项`.
 */

import { normalizeForQuoteMatch } from './living-memory.mjs';

const MIN_QUOTE_NON_WS_CHARS = 16;
const VALID_OPS = new Set(['sum', 'difference', 'ratio', 'percent-change']);

function escapeMarkdownPlain(value, maxLen = 1000) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLen)
    .replace(/\[([SP]\d+)\]/gu, '($1)')
    .replace(/[\\`*_{}[\]<>|#!]/gu, '\\$&');
}

function quoteContainsNumber(quote, targetValue) {
  const normalized = String(quote ?? '').replace(/,/gu, '');
  const tokens = normalized.split(/[^\d.+-]+/u).filter(Boolean);
  return tokens.some((tok) => {
    const parsed = Number(tok);
    return Number.isFinite(parsed) && Math.abs(parsed - targetValue) <= 1e-9 * Math.max(1, Math.abs(targetValue));
  });
}

function quoteInSource(quote, sourceText) {
  const cleanQuote = String(quote ?? '');
  if (cleanQuote.replace(/\s/gu, '').length < MIN_QUOTE_NON_WS_CHARS) {
    return false;
  }
  const normQuote = normalizeForQuoteMatch(cleanQuote);
  const normSource = normalizeForQuoteMatch(sourceText);
  return Boolean(normQuote) && normSource.includes(normQuote);
}

/**
 * Verifies a single finding's quote provenance and optional derived arithmetic calculation.
 */
export function verifyEvidenceFinding(finding, sources = []) {
  if (!finding || typeof finding !== 'object') return '发现条目格式无效。';
  if (!String(finding.statement || '').trim()) return '结论 statement 不能为空。';
  if (!Array.isArray(finding.evidence) || finding.evidence.length === 0) {
    return '每条结论至少需要 1 条原文证据。';
  }
  const byId = new Map(sources.map((s) => [s.id, s]));

  for (const ev of finding.evidence) {
    const src = byId.get(ev?.sourceId);
    if (!src || !quoteInSource(ev?.quote, src.text)) {
      return `引文未在来源 ${String(ev?.sourceId || '(unknown)')} 原文中原字出现（或不足 ${MIN_QUOTE_NON_WS_CHARS} 非空字符）。`;
    }
  }

  if (!finding.calculation) return null;

  const { operation, inputs, value, unit, asOf } = finding.calculation;
  if (!VALID_OPS.has(operation)) return `不支持的运算类型：${String(operation)}。`;
  if (!Array.isArray(inputs) || inputs.length !== 2 || inputs.some((inp) => !inp || !Number.isFinite(inp.value))) {
    return '数值推导必须包含两个有限数值输入。';
  }
  if (!Number.isFinite(value)) return '推导结果 value 必须为有限数值。';

  for (const inp of inputs) {
    const matchedEvidence = finding.evidence.some(
      (ev) => ev.sourceId === inp.sourceId && normalizeForQuoteMatch(ev.quote) === normalizeForQuoteMatch(inp.quote),
    );
    if (!matchedEvidence) return `推导输入未绑定到已校验的 evidence（来源 ${String(inp.sourceId)}）。`;
    if (!quoteContainsNumber(inp.quote, inp.value)) return `引文中未找到推导输入数值 ${inp.value}。`;
    if (!inp.unit || !String(inp.quote).includes(String(inp.unit))) {
      return `引文中未包含推导输入单位 ${String(inp.unit || '')}。`;
    }
    if (!inp.asOf || !String(inp.quote).includes(String(inp.asOf))) {
      return `引文中未包含推导输入日期/口径 ${String(inp.asOf || '')}。`;
    }
  }

  const [left, right] = inputs;
  if (left.unit !== right.unit || left.asOf !== right.asOf || asOf !== left.asOf) {
    return '两个推导输入的单位或日期口径不一致。';
  }

  let expected;
  if (operation === 'sum') expected = left.value + right.value;
  else if (operation === 'difference') expected = left.value - right.value;
  else if (operation === 'ratio') expected = right.value === 0 ? NaN : left.value / right.value;
  else expected = left.value === 0 ? NaN : ((right.value - left.value) / left.value) * 100;

  const expectedUnit = operation === 'ratio' ? 'ratio' : operation === 'percent-change' ? '%' : left.unit;
  if (
    unit !== expectedUnit
    || !Number.isFinite(expected)
    || Math.abs(value - expected) > 1e-9 * Math.max(1, Math.abs(expected))
  ) {
    return `数值复算不一致：声明 ${value} ${unit}，确定性复算应为 ${Number.isFinite(expected) ? expected : 'NaN'} ${expectedUnit}。`;
  }

  return null;
}

/**
 * Verifies all findings & conflicting source positions, then deterministically renders
 * a citation-indexed Markdown brief with side-by-side conflicts and an explicit Unresolved section.
 */
export function verifyAndRenderBrief({
  title = '核查简报',
  findings = [],
  conflicts = [],
  unresolved = [],
  sources = [],
} = {}) {
  const problems = [];
  const sourceList = Array.isArray(sources) ? sources : [];
  const byId = new Map(sourceList.map((s) => [s.id, s]));

  if (sourceList.length === 0 && (findings.length > 0 || conflicts.length > 0)) {
    problems.push({ path: 'sources', message: '缺少原始来源列表 sources。' });
  }

  findings.forEach((finding, idx) => {
    const err = verifyEvidenceFinding(finding, sourceList);
    if (err) problems.push({ path: `findings[${idx}]`, message: err });
  });

  (Array.isArray(conflicts) ? conflicts : []).forEach((conflict, cIdx) => {
    const positions = Array.isArray(conflict?.positions) ? conflict.positions : [];
    if (positions.length < 2) {
      problems.push({ path: `conflicts[${cIdx}]`, message: '分歧对照至少需要 2 个来源立场。' });
      return;
    }
    positions.forEach((pos, pIdx) => {
      const src = byId.get(pos?.sourceId);
      if (!src || !quoteInSource(pos?.quote, src.text)) {
        problems.push({
          path: `conflicts[${cIdx}].positions[${pIdx}]`,
          message: `分歧立场原话未在来源 ${String(pos?.sourceId || '(unknown)')} 中原字匹配。`,
        });
      }
    });
  });

  if (problems.length > 0) {
    return { ok: false, problems, markdown: '', citations: [] };
  }

  let report = `# ${escapeMarkdownPlain(title, 200)}\n\n## 已核实结论`;
  const citations = [];
  if (findings.length === 0) {
    report += '\n- 暂无可证实结论。';
  } else {
    for (const finding of findings) {
      report += `\n- ${escapeMarkdownPlain(finding.statement)}`;
      for (const ev of finding.evidence) {
        report += ' ';
        const startByte = Buffer.byteLength(report, 'utf8');
        report += `[${ev.sourceId}]`;
        citations.push({ sourceId: ev.sourceId, startByte, endByte: Buffer.byteLength(report, 'utf8') });
      }
    }
  }

  if (Array.isArray(conflicts) && conflicts.length > 0) {
    report += '\n\n## 分歧来源对照';
    for (const conflict of conflicts) {
      report += `\n- **${escapeMarkdownPlain(conflict.topic || '分歧点', 180)}**`;
      for (const pos of conflict.positions) {
        report += `\n  - ${escapeMarkdownPlain(pos.label || pos.sourceId, 80)}：「${escapeMarkdownPlain(pos.quote, 360)}」 [${pos.sourceId}]`;
      }
    }
  }

  const cleanGaps = (Array.isArray(unresolved) ? unresolved : [])
    .map((g) => String(g || '').trim())
    .filter(Boolean);
  if (cleanGaps.length > 0) {
    report += `\n\n## 未核实 / 空白项\n${cleanGaps.map((g) => `- ${escapeMarkdownPlain(g, 360)}`).join('\n')}`;
  }

  report += '\n\n## 来源';
  for (const src of sourceList) {
    const label = escapeMarkdownPlain(src.title || src.id, 180);
    const suffix = src.url ? ` — ${src.url}` : '（本机/提供文稿）';
    report += `\n- [${src.id}] ${label}${suffix}`;
  }

  return { ok: true, problems: [], markdown: report, citations };
}
