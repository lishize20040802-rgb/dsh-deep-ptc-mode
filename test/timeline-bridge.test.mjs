import test from 'node:test';
import assert from 'node:assert/strict';
import { assignmentLine, goalEdit, goalPatches, installTimelineBridge, progressOf, TIMELINE_GUIDANCE, treeMark, withTasks } from '../lib/timeline-bridge.mjs';
import { BRIEF_EVENT } from '../lib/brief-state.mjs';

const goal = (id, text, extra = {}) => ({ id, section: 'goal', text, basis: 'confirmed', status: 'open', ...extra });
const task = (id, title, extra = {}) => ({ id, parent: null, title, status: 'pending', done: [0, 1], timeShare: 1, ...extra });
const brief = (items, extra = {}) => ({ v: 1, rev: 1, items, messages: [], ...extra });

test('confirmed goals become root tasks; rewording and revoking follow; pending goals wait for review', () => {
  const state = brief([
    goal('G1', 'Export the report as PDF'), goal('G2', 'Add a dark theme', { status: 'done' }),
    goal('G3', 'Not reviewed yet', { basis: 'user' }), { id: 'C1', section: 'constraint', text: 'No new dependencies', basis: 'confirmed', status: 'open' },
  ]);
  assert.deepEqual(goalPatches(state, undefined), [
    { id: 'g1', title: 'Export the report as PDF', description: 'Task brief G1' },
    { id: 'g2', title: 'Add a dark theme', description: 'Task brief G2', status: 'done' },
  ]);
  const tree = { tasks: [task('g1', 'Export the report as PDF'), task('g2', 'Add a dark theme')] };
  assert.deepEqual(goalPatches(state, tree), [], 'in step: nothing to write');
  const changed = brief([goal('G1', 'Export the report as Word'), goal('G2', 'Add a dark theme', { status: 'dropped' })]);
  assert.deepEqual(goalPatches(changed, tree), [
    { id: 'g1', title: 'Export the report as Word', note: 'Reworded on the task brief card' },
    { id: 'g2', status: 'retired', subtree: true, note: 'Revoked on the task brief card' },
  ]);
  const noted = { tasks: [task('g1', 'Export the report as PDF', { description: 'Task brief G1' }), task('g1-a', 'Render', { parent: 'g1', description: '' })] };
  assert.deepEqual(goalPatches(brief([goal('G2', 'Other')]), noted).at(-1), { id: 'g1', status: 'retired', subtree: true, note: 'Revoked on the task brief card' },
    'a goal deleted from the card retires its node');
  assert.deepEqual(goalPatches(brief([]), tree), [], 'a tree without goal nodes of this brief is left alone');
  assert.deepEqual(goalPatches(brief([goal('G1', '导出为 Word')]), { tasks: [task('g1', '导出为 PDF')] }), [{ id: 'g1', title: '导出为 Word', note: '已在任务卡上改写' }],
    'notes follow the language of the user’s words');
  assert.equal(treeMark(brief([], { since: 41 })), 'Deep PTC task brief after m41');
});

test('the model works under the goals; renaming, moving or retiring a goal, or a new root, goes through the brief', () => {
  const state = brief([goal('G1', 'Export')]);
  const tree = { tasks: [task('g1', 'Export'), task('g1-render', 'Render pages', { parent: 'g1' })] };
  const edit = tasks => goalEdit(tree, state, { tasks });
  assert.equal(edit([{ id: 'g1-fonts', parent: 'g1', title: 'Embed fonts' }, { id: 'g1-render', status: 'done', note: 'ok' }]), undefined);
  assert.equal(edit([{ id: 'g1', status: 'active', note: 'started' }]), undefined, 'progress on a goal is the model\'s');
  assert.equal(edit([{ id: 'g1', title: 'Export everything' }]), 'g1');
  assert.equal(edit([{ id: 'g1', status: 'retired', note: 'no longer needed' }]), 'g1');
  assert.equal(edit([{ id: 'g1', parent: 'g1-render' }]), 'g1');
  assert.equal(edit([{ id: 'polish', title: 'Polish the UI' }]), 'polish');
});

test('card blocks naming a task are filled from the tree; without Timeline they stay as written', () => {
  const tasks = [task('g1', 'Export'), task('a', 'Render', { parent: 'g1', status: 'done', timeShare: 3 }),
    task('b', 'Fonts', { parent: 'g1', status: 'active', done: [1, 2] }), task('c', 'Old', { parent: 'g1', status: 'retired' })];
  assert.equal(progressOf(tasks, tasks[0]), (3 * 1 + 1 * 0.5) / 4);
  const state = brief([goal('G1', 'Export')]);
  const view = { activeTreeId: 't1', trees: [{ id: 't1', description: treeMark(state), tasks }] };
  const session = { id: 's1', header: { agentPreset: 'deep-ptc' } };
  const ctx = { get: name => name === 'timeline' ? { stateOf: () => ({ view }), available: () => true } : undefined };
  const runtime = { ctx, brief: () => state };
  const args = { title: 'Export', task: 'g1', subtitle: 'halfway', blocks: [{ type: 'progress', task: 'g1' }, { type: 'steps', task: 'g1' }, { type: 'text', text: 'x' }] };
  assert.deepEqual(withTasks(args, session, runtime), { title: 'Export', subtitle: 'Export · halfway', blocks: [
    { type: 'progress', items: [{ label: 'Render', value: 100 }, { label: 'Fonts', value: 50 }] },
    { type: 'steps', items: [{ label: 'Render', state: 'done' }, { label: 'Fonts', state: 'active' }] },
    { type: 'text', text: 'x' },
  ] });
  assert.equal(withTasks(args, session, { ctx: undefined }), args);
  assert.deepEqual(withTasks({ title: 't', blocks: [{ type: 'progress', task: 'nope' }] }, session, runtime).blocks, [{ type: 'progress', task: 'nope' }]);
  assert.equal(assignmentLine(session, ['a', ' b '], runtime), 'Timeline: tree=t1; tasks=a,b');
  assert.equal(assignmentLine(session, [], runtime), undefined);
  assert.equal(assignmentLine({ id: 's2', header: { agentPreset: 'ptc' } }, ['a'], runtime), undefined, 'other modes are untouched');
});

function fixture({ preset = 'deep-ptc', live = true } = {}) {
  const view = { activeTreeId: null, trees: [] };
  const hooks = new Map(), sections = [], calls = [], warnings = [];
  const session = { id: 's1', header: { agentPreset: preset } };
  const agent = { id: 'a1', session };
  let state = brief([]);
  const ctx = {
    get: name => ({
      timeline: { stateOf: () => ({ view }), available: () => true },
      agents: { get: id => live && id === session.id ? agent : undefined },
    })[name],
    on: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
    effect: fn => fn(),
    systemPrompt: { section: spec => { sections.push(spec); return () => {}; } },
    tools: { registered: () => ({}) },
    logger: { warn: (...args) => warnings.push(args) },
  };
  // Timeline's tools, as the host's pipeline would run them.
  const pipeline = {
    ToolExecutionPipeline: class { constructor(_ctx, source) { this.source = source; } },
    async executeToolBatch({ agent: caller, calls: batch }) {
      assert.equal(caller, agent);
      const [{ id, name, arguments: raw }] = batch;
      const args = JSON.parse(raw);
      calls.push({ id, name, args });
      if (name === 'timeline_tree') { view.trees.push({ id: 't1', title: args.title, description: args.description, tasks: [] }); view.activeTreeId = 't1'; }
      else {
        const tree = view.trees.find(row => row.id === args.tree);
        for (const patch of args.tasks) {
          const at = tree.tasks.findIndex(row => row.id === patch.id);
          if (at < 0) tree.tasks.push(task(patch.id, patch.title, { status: patch.status ?? 'pending' }));
          else tree.tasks[at] = { ...tree.tasks[at], ...patch };
        }
      }
      return { results: [{ result: { isError: false, value: {} } }] };
    },
  };
  installTimelineBridge(ctx, { readBrief: () => state, loadPipeline: async () => pipeline });
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  return { ctx, hooks, sections, calls, view, session, agent, warnings, settle, setBrief: next => { state = next; } };
}

test('the user\'s decisions on the brief reach the tree through Timeline\'s own tools', async () => {
  const f = fixture();
  f.setBrief(brief([goal('G1', 'Export the report')], { since: 7 }));
  f.hooks.get('session/event')(f.session, { type: BRIEF_EVENT });
  await f.settle();
  assert.deepEqual(f.calls.map(call => [call.name, call.args]), [
    ['timeline_tree', { action: 'start', title: 'Export the report', description: 'Deep PTC task brief after m7' }],
    ['timeline_tasks', { tree: 't1', tasks: [{ id: 'g1', title: 'Export the report', description: 'Task brief G1' }] }],
  ]);
  f.hooks.get('session/event')(f.session, { type: BRIEF_EVENT });
  f.hooks.get('session/event')(f.session, { type: 'assistant/message' });
  await f.settle();
  assert.equal(f.calls.length, 2, 'a brief already in step writes nothing');

  // The model's own edit of a goal node is refused; work under it and the host's sync pass.
  const preExecute = f.hooks.get('tools/pre-execute');
  const next = () => 'next';
  const refused = preExecute({ name: 'timeline_tasks', callId: 'c1', agent: f.agent, arguments: { tasks: [{ id: 'g1', status: 'retired', note: 'x' }] } }, next);
  assert.equal(refused.kind, 'deny');
  assert.match(refused.reason, /^g1: .*task_brief action=change/u);
  assert.equal(preExecute({ name: 'timeline_tasks', callId: 'c2', agent: f.agent, arguments: { tasks: [{ id: 'g1-a', parent: 'g1', title: 'Step' }] } }, next), 'next');
  assert.equal(preExecute({ name: 'timeline_tasks', callId: f.calls[1].id, agent: f.agent, arguments: { tasks: [{ id: 'g1', status: 'retired' }] } }, next), 'next');
  assert.equal(preExecute({ name: 'timeline_tasks', callId: 'c3', agent: f.agent, arguments: { tree: 'other', tasks: [{ id: 'g1', status: 'retired' }] } }, next), 'next', 'other trees are the model\'s');

  const [section] = f.sections;
  assert.equal(section.text({ agent: f.agent }), TIMELINE_GUIDANCE);
  assert.equal(section.text({ agent: { session: { id: 'sub', header: { agentPreset: 'deep-ptc', parentSession: 's1' } } } }), '');
});

test('a conversation in another mode is untouched, and a sync without a live agent waits for its next step', async () => {
  const other = fixture({ preset: 'ptc' });
  other.setBrief(brief([goal('G1', 'Export')]));
  other.hooks.get('session/event')(other.session, { type: BRIEF_EVENT });
  await other.settle();
  assert.equal(other.calls.length, 0);
  assert.equal(other.sections[0].text({ agent: other.agent }), '');
  assert.equal(other.hooks.get('tools/pre-execute')({ name: 'timeline_tasks', agent: other.agent, arguments: { tasks: [{ id: 'x' }] } }, () => 'next'), 'next');

  const idle = fixture({ live: false });
  idle.setBrief(brief([goal('G1', 'Export')]));
  idle.hooks.get('session/event')(idle.session, { type: BRIEF_EVENT });
  await idle.settle();
  assert.equal(idle.calls.length, 0);
  idle.ctx.get = (get => name => name === 'agents' ? { get: () => idle.agent } : get(name))(idle.ctx.get);
  assert.equal(await idle.hooks.get('agent/pre-step')({ agent: idle.agent }, async () => 'decision'), 'decision');
  await idle.settle();
  assert.deepEqual(idle.calls.map(call => call.name), ['timeline_tree', 'timeline_tasks']);
});

test('the bridge is installed where the host pipeline can run Timeline\'s tools', async () => {
  // The pipeline reads ctx.tools: without `tools` in the inject list every sync fails at run time
  // (found on 0.2.3-alpha.4), and no stand-in context catches it.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../lib/index.mjs', import.meta.url), 'utf8');
  const [, services] = source.match(/ctx\.inject\(\[([^\]]*)\], child => installTimelineBridge/u) ?? [];
  assert.deepEqual(services?.split(',').map(name => name.trim().replace(/'/gu, '')).sort(), ['systemPrompt', 'timeline', 'tools']);
});
