import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, normalizeDisabledTools } from '../lib/tools/tool-overrides.mjs';

function stub() {
  const calls = { restrict: [], guards: [], sections: [] };
  const ctx = {
    tools: {
      restrict: filter => { calls.restrict.push(filter); return () => {}; },
      guard: guard => { calls.guards.push(guard); return () => {}; },
    },
    systemPrompt: { section: row => { calls.sections.push(row); return () => {}; } },
    effect: run => { const dispose = run(); return typeof dispose === 'function' ? dispose : () => {}; },
  };
  return { ctx, calls };
}

test('a silent disable masks the tool and guards execution without adding prompt text', () => {
  const { ctx, calls } = stub();
  apply(ctx, { disabled: ['web_fetch'] });
  assert.deepEqual(calls.restrict, [{ deny: ['web_fetch'] }]);
  assert.match(calls.guards[0]({ name: 'web_fetch' }), /disabled/u);
  assert.equal(calls.guards[0]({ name: 'web_search' }), undefined);
  assert.equal(calls.sections.length, 0, 'no section for a pure disable');
});

test('replacement rows keep their section and list only the replacements', () => {
  const { ctx, calls } = stub();
  apply(ctx, { overrides: [{ tool: 'todo_write', row: 'tool-todo', replacement: '' }], disabled: ['web_fetch'] });
  assert.deepEqual(calls.restrict, [{ deny: ['todo_write', 'web_fetch'] }]);
  assert.equal(calls.sections.length, 1);
  const text = calls.sections[0].text({ agent: undefined, scope: undefined, toolStep: undefined });
  assert.match(text, /todo_write/u);
  assert.doesNotMatch(text, /web_fetch/u, 'a pure disable adds no text even beside a replacement');
});

test('the disabled list is normalized and never names the program entry', () => {
  assert.deepEqual(normalizeDisabledTools(['web_fetch', 'web_fetch', 'run_code', '', 'read']), ['read', 'web_fetch']);
  assert.deepEqual(normalizeDisabledTools(undefined), []);
});