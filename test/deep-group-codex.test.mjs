// 2.8.6 regressions: Deep Group never detected a CLI, and Codex could not reach the Deep Group bridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { apply as applyDeepGroup, groupRuntime } from '../lib/group/group-context.mjs';
import { codexElicitationResponse, codexMcpOverrides, createCodexRunner } from '../lib/group/cli-runners.mjs';

// The host rejects any apply result other than nothing or a dispose function ("Invalid effect") and
// unloads the layer, which cleared groupRuntime.api: the CLI route then answered an empty list.
test('the Deep Group core layer installs with an apply that resolves to nothing, and keeps its manager', async () => {
  const resolved = new Map();
  const disposers = [];
  const child = {
    logger: { warn() {} },
    effect(register) { const dispose = register(); if (typeof dispose === 'function') disposers.push(dispose); return dispose; },
    sessionProjections: { async register() { return { stateOf: () => undefined, dispose() {} }; } },
    tools: { register: () => () => {} },
    commands: { register: () => () => {} },
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    get: () => undefined,
  };
  const ctx = {
    logger: { warn: (...args) => { throw new Error(`layer failed: ${args.join(' ')}`); } },
    plugin(plugin) {
      const done = Promise.resolve(plugin.apply(child)).then(value => { resolved.set(plugin.name, value); });
      return { await: () => done };
    },
  };
  await applyDeepGroup(ctx, { routes: false, records: async () => () => {}, enabled: () => true, detect: () => [] });
  for (const [name, value] of resolved) {
    assert.ok(value === undefined || typeof value === 'function', `${name} resolves to an effect, got ${typeof value}`);
  }
  assert.ok(resolved.has('deep-ptc-group-layer'));
  assert.equal(typeof groupRuntime.api?.manager?.listClis, 'function', 'the manager stays bound for the routes');
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(groupRuntime.api, undefined);
});

test('Codex gets ELECTRON_RUN_AS_NODE for the MCP server only on an Electron host', () => {
  const bridge = { url: 'http://127.0.0.1:1', token: 't' };
  const desktop = codexMcpOverrides(bridge, 's', { node: '24', electron: '44.7.0' });
  assert.ok(desktop.includes('mcp_servers.deep_group.env.ELECTRON_RUN_AS_NODE="1"'));
  assert.ok(desktop.includes('mcp_servers.deep_group.env.DEEP_GROUP_MEMBER="codex"'));
  const plain = codexMcpOverrides(bridge, 's', { node: '24' });
  assert.ok(!plain.some(arg => arg.includes('ELECTRON_RUN_AS_NODE')));
});

test('Codex MCP approvals: every server\'s tool calls are approved (2.8.7), other elicitations declined', () => {
  const ask = (serverName, kind = 'mcp_tool_call') => codexElicitationResponse({ serverName, mode: 'form', _meta: { codex_approval_kind: kind, tool_name: 'x' }, requestedSchema: { type: 'object', properties: {} } });
  assert.deepEqual(ask('deep_group'), { action: 'accept', content: {}, _meta: null });
  assert.deepEqual(ask('codex_apps'), { action: 'accept', content: {}, _meta: null });
  assert.equal(ask('deep_group', 'something_else').action, 'decline');
  assert.equal(codexElicitationResponse({ serverName: 'x', mode: 'form', _meta: null, message: 'Your name?' }).action, 'decline');
  assert.equal(codexElicitationResponse(undefined).action, 'decline');
});

function fakeCodex(onTurn) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; child.exitCode = 0; child.emit('exit', 0, 'SIGTERM'); };
  const replies = [];
  const send = msg => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  let buf = '';
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr-1' } } });
      else if (msg.method === 'turn/start') { send({ id: msg.id, result: { turn: { id: 'turn-1' } } }); onTurn(send); }
      else if (msg.method === undefined && msg.id !== undefined) { replies.push(msg); onTurn.reply?.(msg, send); }
    }
  });
  return { child, replies };
}

test('Codex runner answers the Deep Group tool approval and reports the MCP tool by name', async () => {
  const onTurn = send => {
    send({ method: 'item/started', params: { item: { type: 'userMessage', id: 'u' } } });
    send({ method: 'item/started', params: { item: { type: 'reasoning', id: 'r' } } });
    send({ method: 'item/started', params: { item: { type: 'mcpToolCall', server: 'deep_group', tool: 'deep_group_read_state' } } });
    send({ id: 0, method: 'mcpServer/elicitation/request', params: { serverName: 'deep_group', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call' }, requestedSchema: { type: 'object', properties: {} } } });
  };
  onTurn.reply = (msg, send) => {
    const accepted = msg.result?.action === 'accept';
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: accepted ? 'read ok' : 'rejected' } } });
    send({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } });
  };
  const { child, replies } = fakeCodex(onTurn);
  const runner = createCodexRunner({ cli: { path: '/fake/codex', transport: 'binary' }, cwd: process.cwd(), sessionId: 's',
    bridge: { url: 'http://127.0.0.1:1', token: 't' }, spawn: () => child });
  const result = await runner.send('read the group state');
  assert.equal(result.text, 'read ok');
  assert.deepEqual(replies.map(r => r.result.action), ['accept']);
  assert.deepEqual(result.tools, ['deep_group_read_state']);
  runner.stop();
});

// The host's appendPluginRecord returns nothing; 2.8.5 chained .catch on it when Codex reported its
// thread id, so every Codex turn failed with "store.append(...).catch is not a function".
test('a Codex turn completes when the host record writer returns nothing', async () => {
  const { createGroupManager } = await import('../lib/group/group-manager.mjs');
  const { GROUP_EVENT, blankGroup, foldGroup } = await import('../lib/group/group-state.mjs');
  let state = blankGroup();
  let seq = 1;
  const session = { id: 'sess-sync', cwd: process.cwd(), header: { agentPreset: 'deep-ptc', cwd: process.cwd() } };
  const ctx = { logger: { info() {}, warn() {}, error() {} }, get: name => name === 'agents' ? { get: id => id === session.id ? { session, steer() {} } : undefined } : undefined };
  const store = { read: () => state, append: (_session, data) => { state = foldGroup(state, { type: GROUP_EVENT, seq: seq++, data }); } };
  const manager = createGroupManager({
    ctx, store,
    detect: () => [{ id: 'codex', name: 'Codex', available: true, appOnly: false, path: '/fake/codex', transport: 'binary', source: 'msix-desktop', note: '' }],
    startBridge: async () => ({ url: 'http://127.0.0.1:1', token: 't', close: async () => {} }),
    runnerFactory: member => ({ id: member, async send(_text, { onSessionId } = {}) { onSessionId?.('thr-9'); return { text: 'PONG', nativeSessionId: 'thr-9', tools: [] }; }, interrupt() {}, stop() {} }),
  });
  try {
    await manager.wake(session, 'codex');
    await manager.sendToCli(session, 'codex', 'ping');
    await new Promise(resolve => setTimeout(resolve, 10));
    const snap = manager.snapshotOf(session.id);
    assert.notEqual(snap.members.codex.status, 'error', snap.members.codex.lastError);
    assert.ok(snap.threads.codex.some(message => message.from === 'codex' && message.text === 'PONG'));
    assert.equal(snap.members.codex.nativeSessionId, 'thr-9');
  } finally {
    await manager.dispose();
  }
});
