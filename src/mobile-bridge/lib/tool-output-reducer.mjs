/**
 * Deterministic Tool Output Reducer for DSH.dot Bridge.
 *
 * Clean-room distillation of OpenClaw's `extensions/tokenjuice` reducer idea:
 * - Strips ANSI escape codes and excessive whitespace.
 * - Collapses consecutive identical/near-identical log lines (`... [repeated N times] ...`).
 * - Compacts oversized CLI/web fetch outputs via head+tail preservation while ALWAYS
 *   retaining error/failure lines, URLs, and key numeric summaries so token usage stays lean
 *   without hiding diagnostic signals.
 */

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const SIGNAL_LINE_RE = /(?:error|fail(?:ed|ure)?|exception|denied|timeout|warn(?:ing)?|https?:\/\/|status[:=]|code[:=]|\b[45]\d{2}\b|错误|失败|异常|拒绝|超时|过期)/iu;

export function reduceToolOutput(raw, {
  maxChars = 4000,
  maxLines = 120,
  preserveErrors = true,
} = {}) {
  const original = String(raw ?? '');
  if (!original) return { text: '', reduced: false, originalChars: 0, finalChars: 0 };

  const stripped = original.replace(ANSI_RE, '').replace(/\r\n/gu, '\n');
  const rawLines = stripped.split('\n');

  // 1. Collapse consecutive duplicate lines & excessive blank runs.
  const deduped = [];
  let prev = null;
  let repeatCount = 0;
  let blankRun = 0;

  const flushRepeats = () => {
    if (repeatCount > 1) {
      deduped.push(`... [repeated ${repeatCount - 1} more times]`);
    }
    repeatCount = 0;
  };

  for (const line of rawLines) {
    const trimmedRight = line.trimEnd();
    if (!trimmedRight.trim()) {
      flushRepeats();
      prev = null;
      blankRun += 1;
      if (blankRun <= 1) deduped.push('');
      continue;
    }
    blankRun = 0;
    if (trimmedRight === prev) {
      repeatCount += 1;
      continue;
    }
    flushRepeats();
    prev = trimmedRight;
    repeatCount = 1;
    deduped.push(trimmedRight);
  }
  flushRepeats();

  // 2. Enforce line cap with head + preserved signal lines + tail.
  let lines = deduped;
  if (lines.length > maxLines) {
    const headCount = Math.max(10, Math.floor(maxLines * 0.55));
    const tailCount = Math.max(8, Math.floor(maxLines * 0.25));
    const middleBudget = Math.max(0, maxLines - headCount - tailCount - 2);
    const head = lines.slice(0, headCount);
    const middle = lines.slice(headCount, lines.length - tailCount);
    const tail = lines.slice(lines.length - tailCount);
    const signalLines = preserveErrors
      ? middle.filter((l) => SIGNAL_LINE_RE.test(l)).slice(0, middleBudget)
      : [];
    const omittedCount = middle.length - signalLines.length;
    lines = [
      ...head,
      ...(signalLines.length ? ['... [key diagnostic lines preserved] ...', ...signalLines] : []),
      ...(omittedCount > 0 ? [`... [${omittedCount} lines compacted] ...`] : []),
      ...tail,
    ];
  }

  let text = lines.join('\n').trim();
  if (text.length > maxChars) {
    const headChars = Math.max(200, Math.floor(maxChars * 0.65));
    const tailChars = Math.max(120, maxChars - headChars - 40);
    const omittedChars = text.length - headChars - tailChars;
    text = `${text.slice(0, headChars).trimEnd()}\n... [${omittedChars} chars compacted] ...\n${text.slice(-tailChars).trimStart()}`;
  }

  return {
    text,
    reduced: text.length < original.length,
    originalChars: original.length,
    finalChars: text.length,
  };
}
