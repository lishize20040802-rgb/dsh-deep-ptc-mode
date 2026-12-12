// 2.8.7: turns survive a restart and concurrent sends, detection stays off the host thread, send errors
// reach the view, and Codex's out-of-sandbox requests become cards the user decides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { createGroupManager } from '../lib/group/group-manager.mjs';
import { GROUP_EVENT, blankGroup, foldGroup, groupRecords, groupView } from '../lib/group/group-state.mjs';
import { codexApprovalRequest, codexApprovalResponse, createCodexRunner } from '../lib/group/cli-runners.mjs';
import { detectClisAsync, runDetection } from '../lib/group/cli-detect-async.mjs';
import { GROUP_ACTION_PATH, installGroupRoutes } from '../lib/group/group-routes.mjs';

const CODEX_ROW = { id: 'codex', name: 'Codex', available: true, appOnly: false, path: 'codex.exe', transport: 'binary', source: 'test', note: '' };

function harness({ records = [], runnerFactory, detect = () => [CODEX_ROW] } = {}) {
  let state = blankGroup();
  let seq = 1;
  const append = (_session, data) => { state = foldGroup(state, { type: GROUP_EVENT, seq: seq++, data }); };
  for (const record of records) append(undefined, record);
  const session = { id: 'sess', cwd: process.cwd(), header: {} };
  const ctx = { logger: { warn() {} }, get: name => name === 'agents' ? { get: id => id === session.id ? { session } : undefined } : undefined };
  const manager = createGroupManager({ ctx, store: { read: () => state, append }, detect,
    startBridge: async () => ({ url: 'http://127.0.0.1:1', token: 't', close: async () => {} }),
    runnerFactory: runnerFactory ?? (member => ({ id: member, async send() { return { text: 'ok', tools: [] }; }, interrupt() {}, stop() {} })) });
  return { manager, session, state: () => state };
}

test('a "running" left by a restart shows as idle and no longer blocks Stop, wake or send', async () => {
  const { manager, session, state } = harness({ records: [groupRecords.wake('codex', 'codex.exe'), groupRecords.memberState('codex', { status: 'running' })] });
  assert.equal(manager.snapshotOf(session.id).members.codex.status, 'idle', 'the view does not show a turn that is not in flight');
  await manager.interrupt(session, 'codex');
  assert.equal(state().members.codex.status, 'idle', 'Stop settles it');
  assert.match(state().members.codex.lastError, /restarted/u);
  const result = await manager.sendToCli(session, 'codex', 'hi');
  assert.equal(result.text, 'ok');
  assert.equal(state().members.codex.lastError, '');
  await manager.dispose();
});

test('two sends at once: the second is refused before it starts a turn', async () => {
  let release;
  let calls = 0;
  const { manager, session } = harness({ runnerFactory: member => ({ id: member,
    async send() { calls += 1; await new Promise(resolve => { release = resolve; }); return { text: 'first', tools: [] }; }, interrupt() {}, stop() {} }) });
  const first = manager.sendToCli(session, 'codex', 'one');
  await assert.rejects(manager.sendToCli(session, 'codex', 'two'), /already running/u);
  assert.throws(() => manager.checkSend(session, 'codex', 'three'), /already running/u);
  while (!release) await new Promise(resolve => setTimeout(resolve, 1));
  release();
  assert.equal((await first).text, 'first');
  assert.equal(calls, 1);
  assert.doesNotThrow(() => manager.checkSend(session, 'codex', 'four'), 'free again once the turn ended');
  await manager.dispose();
});

test('the send route answers a busy member with an error the view can show', async () => {
  const routes = new Map();
  const ctx = { get: name => name === 'webServer' ? { register(route) { routes.set(route.path, route.handler); return () => {}; } } : undefined, logger: { warn() {} } };
  const session = { id: 'sess' };
  installGroupRoutes(ctx, { enabled: () => true, sessionOf: () => session,
    manager: { checkSend() { throw new Error('Codex is already running a turn.'); }, sendToCli() { throw new Error('must not dispatch'); }, snapshotOf: () => ({}) } });
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = GROUP_ACTION_PATH;
  req.headers = { 'content-type': 'application/json' };
  const res = { status: 0, body: '', headersSent: false, setHeader() {}, writeHead(status) { this.status = status; }, end(chunk) { this.body += chunk ?? ''; this.done?.(); } };
  const ended = new Promise(resolve => { res.done = resolve; });
  routes.get(GROUP_ACTION_PATH)(req, res);
  req.emit('data', Buffer.from(JSON.stringify({ sessionId: 'sess', op: 'send', member: 'codex', text: 'hi' })));
  req.emit('end');
  await ended;
  assert.equal(res.status, 409);
  assert.match(JSON.parse(res.body).error, /already running/u);
});

test('detection runs in a worker and never waits on the host thread', async () => {
  // The worker side answers rows, and the host side relays them.
  assert.ok(Array.isArray(runDetection({}).clis));
  const fakeWorker = reply => () => { const worker = new EventEmitter(); worker.terminate = () => {}; setTimeout(() => reply(worker), 1); return worker; };
  assert.deepEqual(await detectClisAsync({ createWorker: fakeWorker(worker => worker.emit('message', { clis: [CODEX_ROW] })) }), [CODEX_ROW]);
  await assert.rejects(detectClisAsync({ createWorker: fakeWorker(worker => worker.emit('message', { error: 'boom' })) }), /boom/u);
  await assert.rejects(detectClisAsync({ timeoutMs: 5, createWorker: () => Object.assign(new EventEmitter(), { terminate() {} }) }), /timed out/u);

  // The manager answers the cache at once and waits only in loadClis.
  let finish;
  const { manager } = harness({ detect: () => new Promise(resolve => { finish = resolve; }) });
  assert.deepEqual(manager.listClis(), [], 'nothing cached yet: no waiting');
  const loading = manager.loadClis();
  while (!finish) await new Promise(resolve => setTimeout(resolve, 1));
  finish([CODEX_ROW]);
  assert.deepEqual(await loading, [CODEX_ROW]);
  assert.deepEqual(manager.listClis(), [CODEX_ROW]);
  await manager.dispose();
});

test('Codex approval requests and answers follow the app-server protocol', () => {
  const command = codexApprovalRequest('item/commandExecution/requestApproval', { command: 'curl https://x', cwd: 'C:\\w', reason: 'network', networkApprovalContext: {} });
  assert.deepEqual(command, { kind: 'command', command: 'curl https://x', cwd: 'C:\\w', reason: 'network', network: true });
  assert.deepEqual(codexApprovalResponse('item/commandExecution/requestApproval', {}, 'once'), { decision: 'accept' });
  assert.deepEqual(codexApprovalResponse('item/fileChange/requestApproval', {}, 'session'), { decision: 'acceptForSession' });
  assert.deepEqual(codexApprovalResponse('item/fileChange/requestApproval', {}, 'reject'), { decision: 'decline' });
  assert.deepEqual(codexApprovalResponse('item/commandExecution/requestApproval', {}, 'cancel'), { decision: 'cancel' });
  const asked = { network: { enabled: true }, fileSystem: { read: null, write: ['D:\\out'], entries: [{ path: { type: 'path', path: 'D:\\more' }, access: 'write' }] } };
  assert.deepEqual(codexApprovalRequest('item/permissions/requestApproval', { cwd: 'C:\\w', reason: null, permissions: asked }).paths, ['D:\\out', 'D:\\more']);
  assert.deepEqual(codexApprovalResponse('item/permissions/requestApproval', { permissions: asked }, 'session'), { permissions: asked, scope: 'session' });
  assert.deepEqual(codexApprovalResponse('item/permissions/requestApproval', { permissions: asked }, 'reject'), { permissions: {}, scope: 'turn' });
  assert.deepEqual(codexApprovalRequest('execCommandApproval', { command: ['git', 'push'], cwd: 'C:\\w', reason: null }).command, 'git push');
  assert.deepEqual(codexApprovalResponse('execCommandApproval', {}, 'once'), { decision: 'approved' });
  assert.deepEqual(codexApprovalResponse('applyPatchApproval', {}, 'reject'), { decision: { denied: { rejection: 'The user declined this request.' } } });
});

function fakeCodex(onTurn, onSteer) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.kill = () => { child.exitCode = 0; child.emit('exit', 0, 'SIGTERM'); };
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
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr' } } });
      else if (msg.method === 'turn/start') { send({ id: msg.id, result: { turn: { id: 'turn' } } }); onTurn(send); }
      else if (msg.method === 'turn/steer') onSteer(msg, send);
      else if (msg.method === 'turn/interrupt') send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'interrupted' } } });
      else if (msg.method === undefined && msg.id !== undefined) {
        replies.push(msg.result);
        send({ method: 'item/completed', params: { item: { type: 'agentMessage', phase: 'final_answer', text: `decision ${JSON.stringify(msg.result.decision)}` } } });
        send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } });
      }
    }
  });
  return { child, replies };
}

const askOutsideSandbox = send => send({ id: 7, method: 'item/commandExecution/requestApproval',
  params: { kind: 'command', threadId: 'thr', turnId: 'turn', itemId: 'i', startedAtMs: 0, environmentId: null, command: 'curl https://example.com', cwd: 'C:\\w', reason: 'needs network' } });

test('Codex accepts follow-ups only for the displayed turn and logs acknowledged input once', { timeout: 5000 }, async t => {
  const requests = [];
  const fake = fakeCodex(() => {}, (msg, send) => {
    requests.push(msg.params);
    send(requests.length === 1 ? { id: msg.id, result: { turnId: 'turn' } }
      : { id: msg.id, error: { message: 'turn mismatch' } });
  });
  const { manager, session, state } = harness({ runnerFactory: (_, options) =>
    createCodexRunner({ ...options, spawn: () => fake.child }) });
  t.after(() => manager.dispose());
  const turn = manager.sendToCli(session, 'codex', 'one');
  const stream = () => manager.snapshotOf(session.id).streams.codex;
  while (!stream()) await new Promise(resolve => setTimeout(resolve, 1));
  const id = stream().id;
  const steer = (text, target = id) => manager.steerTurn(session, 'codex', target, text);
  await assert.rejects(steer('stale', 'old'), /ended/u);
  await steer(' 追加 ');
  assert.deepEqual(requests, [{ threadId: 'thr', expectedTurnId: 'turn',
    input: [{ type: 'text', text: '追加', text_elements: [] }] }]);
  await assert.rejects(steer('rejected'), /turn mismatch/u);
  assert.deepEqual(state().threads.codex.map(item => item.text), ['one', '追加']);
  assert.equal(stream().id, id);
  await manager.interrupt(session, 'codex');
  assert.equal((await turn).interrupted, true);
  await assert.rejects(steer('late'), /ended/u);
  assert.equal(requests.length, 2);
});

test('a follow-up waiting for Codex startup is cancelled by Stop', { timeout: 5000 }, async t => {
  const fake = fakeCodex(() => {});
  fake.child.stdin.removeAllListeners('data');
  const { manager, session } = harness({ runnerFactory: (_, options) =>
    createCodexRunner({ ...options, spawn: () => fake.child }) });
  t.after(() => manager.dispose());
  const turn = manager.sendToCli(session, 'codex', 'one');
  const stream = () => manager.snapshotOf(session.id).streams.codex;
  while (!stream()) await new Promise(resolve => setTimeout(resolve, 1));
  const rejected = assert.rejects(manager.steerTurn(session, 'codex', stream().id, 'two'), /ended/u);
  await manager.interrupt(session, 'codex');
  await rejected;
  await turn;
});

async function codexGroup() {
  const fake = fakeCodex(askOutsideSandbox);
  const { manager, session, state } = harness({ runnerFactory: (member, options) => createCodexRunner({ ...options, spawn: () => fake.child }) });
  const turn = manager.sendToCli(session, 'codex', 'fetch it');
  let card;
  while (!(card = state().cards.find(item => item.kind === 'cli_approval'))) await new Promise(resolve => setTimeout(resolve, 2));
  return { ...fake, manager, session, state, turn, card };
}

test('an out-of-sandbox Codex command waits on a card until the user approves it', async () => {
  const { manager, session, state, turn, card, replies } = await codexGroup();
  assert.equal(card.status, 'pending_auth');
  assert.equal(card.from, 'codex');
  assert.match(card.repro, /curl https:\/\/example\.com/u);
  assert.equal(card.summary, 'needs network');
  assert.equal(card.severity, 'command', 'the view titles it in its own language from this');
  assert.equal(groupView(state()).pendingAuth, 1, 'counted on the header badge');
  assert.ok(state().threads.codex.some(row => row.role === 'card' && row.cardId === card.id), 'shown in the Codex tab');
  assert.deepEqual(replies, [], 'Codex gets no answer before the user decides');
  await manager.decideDelegation(session, card.id, 'once');
  assert.equal((await turn).text, 'decision "accept"');
  assert.equal(state().cards.find(item => item.id === card.id).status, 'approved');
  await manager.dispose();
});

test('rejecting the card declines; Stop cancels it; a card from an ended turn expires', async () => {
  const rejected = await codexGroup();
  await rejected.manager.decideDelegation(rejected.session, rejected.card.id, 'reject');
  assert.equal((await rejected.turn).text, 'decision "decline"');
  assert.equal(rejected.state().cards.find(item => item.id === rejected.card.id).status, 'rejected');
  await rejected.manager.dispose();

  const stopped = await codexGroup();
  await stopped.manager.interrupt(stopped.session, 'codex');
  await stopped.turn;
  assert.deepEqual(stopped.replies, [{ decision: 'cancel' }]);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(stopped.state().cards.find(item => item.id === stopped.card.id).status, 'cancelled');
  await stopped.manager.dispose();

  // After a restart nothing waits for an old card any more.
  const { manager, session, state } = harness({ records: [groupRecords.addCard({ id: 'ga-old', kind: 'cli_approval', from: 'codex', to: 'user', title: 'old', status: 'pending_auth' })] });
  await assert.rejects(manager.decideDelegation(session, 'ga-old', 'once'), /expired/u);
  assert.equal(state().cards.find(item => item.id === 'ga-old').status, 'expired');
  await manager.dispose();
});

test('interrupt breaks a Codex handshake even when no turn ID is available', async () => {
  const { child } = fakeCodex(() => assert.fail('no turn may start'));
  child.stdin.removeAllListeners('data');
  const initialized = Promise.withResolvers();
  child.stdin.once('data', () => initialized.resolve());
  const { manager, session } = harness({
    runnerFactory: (_, opts) => createCodexRunner({ ...opts, spawn: () => child }),
  });
  try {
    const turn = manager.sendToCli(session, 'codex', 'stop at startup');
    await initialized.promise;
    await manager.interrupt(session, 'codex');
    assert.equal((await turn).interrupted, true);
    assert.equal(child.exitCode, 0);
    assert.doesNotThrow(() => manager.checkSend(session, 'codex', 'retry'));
  } finally { await manager.dispose(); }
});

test('releasing a session stops its runner and ignores late output', async () => {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let stops = 0;
  const { manager, session, state } = harness({ runnerFactory: () => ({
    send() { started.resolve(); return response.promise; },
    stop() { stops++; },
  }) });
  try {
    const turn = manager.sendToCli(session, 'codex', 'test');
    await started.promise;
    manager.releaseSession(session);
    response.resolve({ text: 'stale', nativeSessionId: 'stale' });
    assert.equal((await turn).interrupted, true);
    assert.equal(stops, 1);
    assert.equal(state().threads.codex.some(item => item.text === 'stale'), false);
    assert.notEqual(state().members.codex.nativeSessionId, 'stale');
  } finally { await manager.dispose(); }
});
