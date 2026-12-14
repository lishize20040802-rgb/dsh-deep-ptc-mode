import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPostExecute, DEFAULT_MAX_INLINE_TOKENS, normalizeMaxInlineTokens, retainText,
} from '../lib/tools/ptc-spill-limit.mjs';
import { deriveDeepPtc, walkRows } from '../lib/preset/model.mjs';
import snapshot from '../lib/preset/preset.json' with { type: 'json' };

// The host's fixed-density estimate: 4 characters per token plus one block's framing.
const estimateContent = blocks => blocks.reduce((total, block) => total + Math.ceil(block.text.length / 4) + 4, 0);
const formatSpillNotice = (omitted, ref) => `(Omitted ${omitted.count} bytes. Full formatted result stored at: ${ref.locator}. ${ref.retrievalHint})`;

// 79,984 characters price at exactly 20,000 tokens.
const TWENTY_K = 'x'.repeat(79_984);
// 13,984 characters price at exactly 3,500 tokens.
const EXACT_CAP = 'y'.repeat(13_984);

function spillStore(locator = 'spill-1') {
  const calls = [];
  return {
    calls,
    async saveText(input) {
      calls.push(input);
      return {
        locator,
        bytes: Buffer.byteLength(input.content, 'utf8'),
        retrievalHint: 'Use read with offset/limit, or grep this path to search within it.',
      };
    },
  };
}

function contextFor(store) {
  const warnings = [];
  return {
    warnings,
    get: name => name === 'spillStore' ? store : undefined,
    logger: { warn: message => warnings.push(message) },
  };
}

function runCode(extra = {}) {
  return {
    name: 'run_code',
    callId: 'call-1',
    parent: undefined,
    agent: { session: { header: { id: 'session-1' } } },
    ...extra,
  };
}

/** The profile-level spill-policy shape: prepend, await next, then retain over 12,500 tokens. */
function rootSpill(maxInlineTokens, store) {
  return async (exec, result, next) => {
    const decision = await next();
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value') || exec.name === 'read') return decision;
    const content = decision.content ?? result.content;
    if (!content.every(block => block.type === 'text')) return decision;
    const text = content.map(block => block.text).join('');
    if (estimateContent(content) <= maxInlineTokens) return decision;
    const ref = await store.saveText({
      owner: { sessionId: 'session-1' },
      source: { kind: 'tool', toolName: exec.name, callId: exec.callId, label: 'result' },
      suggestedName: `${exec.name}.txt`,
      content: text,
    });
    return { kind: 'accept', content: [{ type: 'text', text: retainText(text, maxInlineTokens, estimateContent, formatSpillNotice, ref) }] };
  };
}

/** Cordis waterfall order: listeners run outermost-first and each wraps the rest. */
function waterfall(listeners, exec, result) {
  let index = 0;
  const dispatch = async () => {
    const listener = listeners[index++];
    return listener === undefined ? { kind: 'accept' } : listener(exec, result, dispatch);
  };
  return dispatch();
}

const child = (ctx, maxInlineTokens = DEFAULT_MAX_INLINE_TOKENS) => createPostExecute(ctx, {
  maxInlineTokens, estimateContent, formatSpillNotice,
});

test('the scoped 3500 listener truncates before the root 12500 policy: one spill, one footer', async () => {
  const store = spillStore('child-spill');
  const ctx = contextFor(store);
  const result = { content: [{ type: 'text', text: TWENTY_K }] };

  const final = await waterfall([rootSpill(12500, store), child(ctx)], runCode(), result);
  const text = final.content.map(block => block.text).join('');

  assert.equal(store.calls.length, 1, 'exactly one spill write');
  assert.equal(store.calls[0].content, TWENTY_K, 'the complete original is persisted');
  assert.ok(estimateContent(final.content) <= 3500, `within 3500 tokens (got ${estimateContent(final.content)})`);
  assert.equal((text.match(/\(Omitted /gu) ?? []).length, 1, 'one footer');
  assert.match(text, /child-spill/u);
  assert.match(text, /\n\n\[\.\.\.\]\n\n/u, 'the omitted middle is marked');
});

test('a non-Deep-PTC scope keeps the root 12500 policy only', async () => {
  const store = spillStore('root-spill');
  const result = { content: [{ type: 'text', text: TWENTY_K }] };

  // Scope admission chooses the listener list: the preset row is not mounted for another scope.
  const final = await waterfall([rootSpill(12500, store)], runCode(), result);
  const text = final.content.map(block => block.text).join('');
  const tokens = estimateContent(final.content);

  assert.equal(store.calls.length, 1);
  assert.equal(store.calls[0].content, TWENTY_K);
  assert.ok(tokens <= 12500 && tokens > 3500, `the root budget still applies (got ${tokens})`);
  assert.match(text, /root-spill/u);
  assert.doesNotMatch(text, /child-spill/u);
});

test('results at or below 3500 tokens and non-direct run_code calls pass through untouched', async () => {
  const store = spillStore();
  const ctx = contextFor(store);
  const handler = child(ctx);

  let decision = await waterfall([handler], runCode(), { content: [{ type: 'text', text: EXACT_CAP }] });
  assert.deepEqual(decision, { kind: 'accept' });

  for (const exec of [runCode({ name: 'read' }), runCode({ parent: { callId: 'outer' } })]) {
    decision = await waterfall([handler], exec, { content: [{ type: 'text', text: TWENTY_K }] });
    assert.deepEqual(decision, { kind: 'accept' });
  }
  assert.equal(store.calls.length, 0);
});

test('a missing or failing spill store keeps the original content', async () => {
  const noStore = contextFor(undefined);
  let decision = await waterfall([child(noStore)], runCode(), { content: [{ type: 'text', text: TWENTY_K }] });
  assert.deepEqual(decision, { kind: 'accept' });
  assert.match(noStore.warnings[0], /no spillStore/u);

  const failing = { async saveText() { throw new Error('disk full'); } };
  const ctx = contextFor(failing);
  decision = await waterfall([child(ctx)], runCode(), { content: [{ type: 'text', text: TWENTY_K }] });
  assert.deepEqual(decision, { kind: 'accept' });
  assert.match(ctx.warnings[0], /disk full/u);
});

test('the preset budget defaults to 3500 and rejects invalid values', () => {
  assert.equal(DEFAULT_MAX_INLINE_TOKENS, 3500);
  assert.equal(normalizeMaxInlineTokens(1200), 1200);
  for (const value of [undefined, -1, 1.5, '3500', Number.NaN]) {
    assert.equal(normalizeMaxInlineTokens(value), 3500);
  }
});

test('the 3500 row exists in Deep PTC and stays out of safe mode', () => {
  const rowsOf = options => {
    const rows = [];
    walkRows(deriveDeepPtc(snapshot, options, 'win32').preset.plugins, row => {
      if (row.name === 'dsh-deep-ptc-mode/ptc-spill-limit') rows.push(row);
    });
    return rows;
  };
  assert.deepEqual(rowsOf({ environment: 'powershell' }), [
    { id: 'ptc-spill-limit', name: 'dsh-deep-ptc-mode/ptc-spill-limit', config: { maxInlineTokens: 3500 } },
  ]);
  assert.deepEqual(rowsOf({ environment: 'powershell', safeMode: true }), []);
});