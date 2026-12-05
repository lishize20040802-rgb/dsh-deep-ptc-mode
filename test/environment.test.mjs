import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/environment.mjs';

test('the local shell and SSH guidance step aside while the user runs the conversation on another host', () => {
  const sections = new Map();
  const remote = { id: 'remote' }, local = { id: 'local' };
  const ctx = {
    provide() {},
    systemPrompt: { section: spec => { sections.set(spec.name, spec); } },
    get: name => name === 'toolEnvironments' ? { selectionOf: session => session === remote ? { host: 'devbox', cwd: '/srv' } : undefined } : undefined,
  };
  apply(ctx, { environment: 'bash', wslDistribution: '', shellNote: '', shellToolHidden: false, ssh: 'SSH guidance' });
  const text = (name, session) => sections.get(name).text({ agent: { session } });
  assert.match(text('deep-ptc:execution-environment', local), /bash/iu);
  assert.match(text('deep-ptc:execution-environment', remote), /execution environment the user selected/u);
  assert.equal(text('deep-ptc:ssh', local), 'SSH guidance');
  assert.equal(text('deep-ptc:ssh', remote), '');

  // Without the environment bundle nothing changes.
  sections.clear();
  apply({ ...ctx, get: () => undefined }, { environment: 'bash', wslDistribution: '', shellNote: '', shellToolHidden: false, ssh: 'SSH guidance' });
  assert.equal(text('deep-ptc:ssh', remote), 'SSH guidance');
});
