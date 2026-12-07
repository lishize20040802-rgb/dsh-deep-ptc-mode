import test from 'node:test';
import assert from 'node:assert/strict';
import { isSubagentSession } from '../lib/session-kind.mjs';
import { branchRefusal, commandRefusal, installSideConversation, isBranchSession, isSideSession, SIDE_READ_ONLY } from '../lib/side-conversation.mjs';
import { installSubagentInteraction, REPORT_TO_PARENT } from '../lib/subagent-interaction.mjs';
import { briefToolDefinition, install as installBrief } from '../lib/brief-context.mjs';
import { clarifyReview, install as installCards } from '../lib/cards-context.mjs';
import { projectToolDefinition } from '../lib/project-context.mjs';

const side = { id: 'side', session: { id: 'side', header: { agentPreset: 'deep-ptc', origin: 'side', parentSession: 'main' } } };

test('the header names a subagent, a side conversation and an older subagent apart', () => {
  const kind = header => [isSubagentSession({ header }), isSideSession({ header }), isBranchSession({ header })];
  assert.deepEqual(kind({ origin: 'subagent', parentSession: 'main', delegationDepth: 1 }), [true, false, true]);
  assert.deepEqual(kind({ origin: 'side', parentSession: 'main' }), [false, true, true]);
  assert.deepEqual(kind({ parentSession: 'main' }), [true, false, true], 'a header from before origin');
  assert.deepEqual(kind({ delegationDepth: 2 }), [true, false, true]);
  assert.deepEqual(kind({}), [false, false, false]);
  assert.equal(branchRefusal({ header: { origin: 'subagent' } }), REPORT_TO_PARENT);
  assert.equal(branchRefusal(side.session), SIDE_READ_ONLY);
  assert.equal(branchRefusal({ header: {} }), undefined);
  assert.match(commandRefusal(side.session), /side conversation.*侧栏对话/u, 'a click gets its answer in both languages');
  assert.equal(commandRefusal({ header: { origin: 'subagent' } }), REPORT_TO_PARENT);
});

test('the user asks and answers in a side conversation as in the main one', async () => {
  const hooks = new Map();
  installSubagentInteraction({ on: (name, listener) => hooks.set(name, listener) });
  const next = () => ({ kind: 'allow' });
  for (const name of ['ask_user', 'ask_user_question', 'ui_card']) assert.deepEqual(hooks.get('tools/pre-execute')({ name, agent: side }, next), { kind: 'allow' });
  assert.equal(await hooks.get('approval/request')({ agent: side }, async () => 'allowed-once'), 'allowed-once');
});

test('a side conversation reads the task but leaves the main conversation to change it', async () => {
  const read = [];
  const runtime = { api: { enabled: () => true, ctx: { get: () => undefined }, read: session => { read.push(session.id); return undefined; } } };
  const exec = { agent: side };
  await assert.rejects(briefToolDefinition(runtime).execute({ action: 'update' }, exec), /side conversation/u);
  await assert.rejects(briefToolDefinition(runtime).execute({ action: 'change' }, exec), /side conversation/u);
  await assert.rejects(clarifyReview('project', {}, exec), /side conversation/u);
  const project = projectToolDefinition({ api: { enabled: () => true, ctx: { get: () => undefined }, store: {} } });
  await assert.rejects(project.execute({ action: 'write' }, exec), /side conversation/u);
  await briefToolDefinition(runtime).execute({ action: 'read' }, exec).catch(() => {});
  assert.deepEqual(read, ['side'], 'reading the brief still works');
});

test('the copy of the brief and of the cards stays the main conversation’s', async () => {
  const inits = new Map();
  const host = {
    logger: { warn() {} }, effect: fn => fn(), on() {}, get: () => undefined,
    sessionProjections: { register: async definition => { inits.set(definition.key, definition.init); return { dispose() {}, stateOf: () => undefined }; } },
    commands: { register() {} }, tools: { register() {} }, systemPrompt: { section() {}, context() {} },
  };
  await installCards(host, async () => () => {}, { enabled: () => true });
  await installBrief(host, async () => () => {}, { installRetryMs: 0 }).catch(() => {});
  const cards = [...inits].find(([key]) => /card/iu.test(key))[1];
  const brief = [...inits].find(([key]) => /brief/iu.test(key))[1];
  assert.deepEqual({ ...cards(side.session.header, 7), versions: undefined }, { ...cards({}), versions: undefined, delegated: true, own: 7, side: true });
  assert.equal(cards({ origin: 'subagent' }, 3).side, undefined);
  assert.equal(brief(side.session.header).delegated, true, 'the brief dock and its buttons stay in the main conversation');
  assert.equal(brief({}).delegated, undefined);
});

test('only a Deep PTC side conversation is told where it is', () => {
  const parts = new Map();
  installSideConversation({ get: () => undefined, systemPrompt: { context: part => { parts.set(part.name, part); return () => {}; } } });
  const text = session => parts.get('deep-ptc:side').text({ agent: { session } });
  assert.equal(text(side.session), SIDE_READ_ONLY);
  assert.equal(text({ header: { agentPreset: 'deep-ptc' } }), '');
  assert.equal(text({ header: { agentPreset: 'ptc', origin: 'side' } }), '');
});
