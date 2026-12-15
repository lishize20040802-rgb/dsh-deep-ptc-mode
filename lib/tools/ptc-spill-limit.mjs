// Cap the outer `run_code` result inside the Deep PTC preset scope.
//
// The host's profile-level spill-policy registers `tools/post-execute` with
// `{ prepend: true }` and a 12,500-token budget. This row registers a plain
// (append) listener in the preset's child scope, so it sits inside that root
// listener: this one truncates first, the root policy then sees a result under
// its own budget and leaves the single spill untouched.
//
// Only a direct, text-only run_code result is handled. Everything else keeps
// the host policy: nested program calls, image results, `read`, and decisions
// that already replaced the canonical value.
import { importHost } from '../core/host.mjs';

export const name = 'deep-ptc-run-code-spill-limit';
export const inject = ['tools'];

/** Default inline budget for one outer run_code result. */
export const DEFAULT_MAX_INLINE_TOKENS = 3500;

const GAP = '\n\n[...]\n\n';

/** Preserve a UTF-16 code point when a text budget cuts between its surrogates. */
function textSlice(text, length, tail) {
  let cut = tail ? text.length - length : length;
  const previous = text.charCodeAt(cut - 1);
  const current = text.charCodeAt(cut);
  if (previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff) {
    cut += tail ? 1 : -1;
  }
  return tail ? text.slice(cut) : text.slice(0, cut);
}

/** Largest contiguous text end fitting a monotonic token estimate. */
function fitText(text, budget, tail, price) {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = textSlice(text, middle, tail);
    if (candidate.length === 0 || price(candidate) <= budget) low = middle;
    else high = middle - 1;
  }
  return textSlice(text, low, tail);
}

/** Accept the preset row's budget, falling back to the Deep PTC default. */
export function normalizeMaxInlineTokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_INLINE_TOKENS;
}

/**
 * Retain the head and tail of `text` under one token budget, with the host's
 * gap marker and footer spelling. Throws when even the footer cannot fit; the
 * caller keeps the original content in that case.
 * @param text - complete result text.
 * @param maxInlineTokens - budget including the gap and footer.
 * @param estimateContent - host token estimator over content blocks.
 * @param formatSpillNotice - host footer formatter.
 * @param ref - saved spill artifact.
 * @returns the retained text, ready to become one text block.
 */
export function retainText(text, maxInlineTokens, estimateContent, formatSpillNotice, ref) {
  const price = value => estimateContent([{ type: 'text', text: value }]);
  const fullBytes = Buffer.byteLength(text, 'utf8');
  const worstNotice = formatSpillNotice({ kind: 'exact', count: fullBytes }, ref);
  if (price(worstNotice) > maxInlineTokens) throw new Error('spill notice exceeds maxInlineTokens');
  const reserved = price(GAP) + price(`\n\n${worstNotice}`);
  const budget = Math.max(0, maxInlineTokens - reserved);
  const head = fitText(text, Math.ceil(budget / 2), false, price);
  const tail = fitText(text.slice(head.length), Math.floor(budget / 2), true, price);
  const keptBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const notice = formatSpillNotice({ kind: 'exact', count: fullBytes - keptBytes }, ref);
  return head.length + tail.length === 0 ? notice : `${head}${GAP}${tail}\n\n${notice}`;
}

/**
 * Build the scoped post-execute listener.
 * @param ctx - preset row context (`spillStore` stays optional).
 * @param options - budget plus the host estimator and footer formatter.
 * @returns a `tools/post-execute` waterfall listener.
 */
export function createPostExecute(ctx, { maxInlineTokens, estimateContent, formatSpillNotice }) {
  const cap = normalizeMaxInlineTokens(maxInlineTokens);
  return async function limitRunCodeOutput(exec, result, next) {
    const decision = await next();
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')
      || exec.name !== 'run_code' || exec.parent !== undefined) return decision;
    const content = decision.content ?? result.content;
    if (!Array.isArray(content) || content.length === 0
      || !content.every(block => block?.type === 'text')) return decision;
    const fullText = content.map(block => block.text ?? '').join('');
    if (estimateContent(content) <= cap) return decision;

    const sessionId = exec.agent?.session?.header?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return decision;
    const spillStore = ctx.get('spillStore');
    if (spillStore === undefined || typeof spillStore.saveText !== 'function') {
      ctx.logger?.warn?.(`${name}: no spillStore; keeping the inline run_code result`);
      return decision;
    }
    let ref;
    try {
      ref = await spillStore.saveText({
        owner: { sessionId },
        source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'result' },
        suggestedName: 'run_code.txt',
        content: fullText,
      });
    } catch (error) {
      ctx.logger?.warn?.(`${name}: ${String(error)}; keeping the inline run_code result`);
      return decision;
    }
    try {
      const retained = retainText(fullText, cap, estimateContent, formatSpillNotice, ref);
      return { ...decision, content: [{ type: 'text', text: retained }] };
    } catch (error) {
      ctx.logger?.warn?.(`${name}: ${String(error)}; keeping the inline run_code result`);
      return decision;
    }
  };
}

export async function apply(ctx, config = {}) {
  const maxInlineTokens = normalizeMaxInlineTokens(config.maxInlineTokens);
  let host;
  try {
    const [estimate, notice] = await Promise.all([
      importHost('@deepseek-ai/dsh-token-meter/estimate'),
      importHost('@deepseek-ai/dsh-spill-policy/notice'),
    ]);
    host = { estimateContent: estimate.estimateContent, formatSpillNotice: notice.formatSpillNotice };
  } catch (error) {
    ctx.logger?.warn?.(`${name}: ${String(error)}; run_code results stay on the root spill policy`);
    return;
  }
  ctx.on('tools/post-execute', createPostExecute(ctx, { maxInlineTokens, ...host }));
}