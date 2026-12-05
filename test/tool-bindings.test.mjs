import test from 'node:test';
import assert from 'node:assert/strict';
import { bindingOf, bindingsOf, offerPerAgent } from '../lib/tool-bindings.mjs';

const def = name => ({ name });

test('bindings are the registrations the scope sees; an ambiguous name is not callable', () => {
  const agent = {};
  const bash = def('bash'), one = def('dup'), two = def('dup');
  const tools = {
    getAll: () => [def('run_code')],
    registrations: { getAll: scope => { assert.equal(scope, agent); return [bash, one, two]; } },
    registered: name => { if (name === 'dup') throw new Error('ambiguous'); return name === 'bash' ? bash : undefined; },
  };
  assert.deepEqual(bindingsOf(tools, agent), [bash]);
  assert.equal(bindingOf(tools, 'bash', agent), bash);
  assert.equal(bindingOf(tools, 'dup', agent), undefined);
  assert.equal(bindingOf(tools, 'missing', agent), undefined);
});

test('a host without the registrations view offers its tools directly', () => {
  const read = def('read');
  const tools = { getAll: () => [read], get: name => name === 'read' ? read : undefined };
  assert.deepEqual(bindingsOf(tools, {}), [read]);
  assert.equal(bindingOf(tools, 'read', {}), read);
});

test('a per-agent tool is offered again before every model step and removed on dispose', async () => {
  class AgentToolRegistry {
    tools = new Map(); added = new Map();
    register(tool) { this.tools.set(tool.name, tool); return () => this.tools.delete(tool.name); }
    set(agent, names) { this.added.set(agent, names); }
  }
  const hooks = new Map(), included = [];
  const ctx = {
    tools: { include: registry => { included.push(registry); return () => included.splice(included.indexOf(registry), 1); } },
    on: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
  };
  const yes = { id: 'a' }, no = { id: 'b' }, broken = { id: 'c' };
  const dispose = offerPerAgent(ctx, AgentToolRegistry, def('virtual_dsh'), agent => {
    if (agent === broken) throw new Error('unreadable');
    return agent === yes;
  });
  const [registry] = included;
  for (const agent of [yes, no, broken]) assert.equal(await hooks.get('agent/pre-step')({ agent }, async () => 'decision'), 'decision');
  assert.deepEqual(registry.added.get(yes), ['virtual_dsh']);
  assert.deepEqual(registry.added.get(no), []);
  assert.deepEqual(registry.added.get(broken), []);
  dispose();
  assert.equal(included.length, 0);
  assert.equal(hooks.size, 0);
  assert.equal(registry.tools.size, 0);
});
