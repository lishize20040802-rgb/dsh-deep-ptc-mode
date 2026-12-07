// Deep PTC and Timeline, the host's experimental task-tree plugin (DSH 0.2.3).
//
// Timeline's tree is the skeleton of the work and the task brief's cards fill it in. Each confirmed
// goal of the brief is a root task of one tree, the brief's tree (G1 → task g1), which the model
// breaks down under that node with timeline_tasks. Constraints, acceptance checks and context stay in
// the brief alone, so the model reads each of them once. The two stay in step both ways:
// - the user's decisions on the brief's cards (a goal confirmed, reworded or revoked) reach the tree
//   through Timeline's own tool, run by the host's pipeline;
// - a model edit that would rename, move or retire a goal node, or put a new root beside them, is
//   refused with a pointer to task_brief: the user approves the change on a card and the tree follows.
// Everything here waits for the `timeline` service and acts only for the main agent of a Deep PTC
// conversation. Without Timeline (off by default) the brief, the cards and the progress reminder
// work as they did before it existed.

import { importHost } from './host.mjs';
import { executeBindings } from './tool-bindings.mjs';
import { isDeepPtcSession } from './session-preset.mjs';
import { BRIEF_EVENT } from './brief-state.mjs';
import { clip, taskTitle } from './task-brief.mjs';
import { isBranchSession } from './side-conversation.mjs';

/** Set while the bridge is installed: the card and brief tools read the tree through it. */
export const timelineRuntime = { ctx: undefined, brief: undefined };

const SYNC_CALL = 'deep-ptc-brief-sync:';
const SYNC_TIMEOUT_MS = 30_000;
const GOAL_TITLE = 60;

export const TIMELINE_GUIDANCE = [
  '## Task brief and Timeline',
  'Timeline is on in this conversation. Its tree is the skeleton of the work and the task brief fills it in: when the user confirms a goal of the brief, the host adds it to the brief\'s tree as a root task (G1 becomes g1). Break each goal down under its node with timeline_tasks and keep progress there; do not start another tree for the brief\'s task. Constraints, acceptance criteria and context live in the brief only: never copy them into task titles, descriptions, notes or details. Goal nodes change only through the brief: file a new goal with task_brief update, reword, revoke or replace one with task_brief action=change; the user confirms on a card and the tree follows.',
  'Cards show the plan: give a progress or steps block task: "<task id>" and the host fills it from that task\'s children; give a ui_card task: "<task id>" to name the task it is about. When a goal\'s node is done, verify its acceptance items, mark them done in the brief and show the result in a ui_card with a progress block. When delegating, pass the subagent its task ids with task_brief assign tasks: [...].',
  'In deep sleep mode, save the tree at every milestone: Timeline\'s interval reports are what the user reads while away. A pause or continue request on the tree is the user\'s word and overrides the run plan; apply it before going on.',
].join('\n');

export const GOAL_EDIT_REFUSED = 'Goal nodes (g1, g2, …) mirror the confirmed goals of the task brief, and only the user changes those. Put new work under a goal (parent: "g1"). To add a goal, file it with task_brief update; to reword, revoke or replace one, use task_brief action=change. The user confirms on a card and the tree follows.';

/** A brief goal's task id in the tree. */
export const goalTask = id => id.toLowerCase();
/** The description that marks the tree of one brief task; a completed task's next one gets a new tree. */
export const treeMark = brief => 'Deep PTC task brief' + (Number.isSafeInteger(brief.since) ? ' after m' + brief.since : '');

/** Timeline's service when it runs for this conversation: a Deep PTC main agent with live storage. */
export function timelineFor(ctx, session) {
  const timeline = ctx?.get?.('timeline');
  if (typeof timeline?.stateOf !== 'function' || !session || isBranchSession(session) || !isDeepPtcSession(ctx, session)) return undefined;
  try { return timeline.available(session) ? timeline : undefined; } catch { return undefined; }
}

/** The tree that carries the brief's goals, if it exists. */
export const briefTree = (view, brief) => view?.trees?.find(tree => tree.description === treeMark(brief));

const goalNote = id => 'Task brief ' + id;
// A node's note is shown to the user in the tree: it follows the language of the goal's own words.
const NOTES = { zh: { reworded: '已在任务卡上改写', revoked: '已在任务卡上撤销' }, en: { reworded: 'Reworded on the task brief card', revoked: 'Revoked on the task brief card' } };
const notes = text => NOTES[/\p{Script=Han}/u.test(text ?? '') ? 'zh' : 'en'];
const retire = (id, text) => ({ id, status: 'retired', subtree: true, note: notes(text).revoked });

/** The patches that bring the tree in line with the brief's confirmed goals; empty when it already is. */
export function goalPatches(brief, tree) {
  const tasks = new Map((tree?.tasks ?? []).map(task => [task.id, task]));
  const patches = [];
  for (const goal of brief.items) {
    if (goal.section !== 'goal' || goal.basis !== 'confirmed') continue;
    const id = goalTask(goal.id), task = tasks.get(id), title = clip(goal.text, GOAL_TITLE);
    if (goal.status === 'dropped') {
      if (task !== undefined && task.status !== 'retired') patches.push(retire(id, goal.text));
    } else if (task === undefined) {
      patches.push({ id, title, description: goalNote(goal.id), ...(goal.status === 'done' ? { status: 'done' } : {}) });
    } else if (task.status !== 'retired' && task.title !== title) {
      patches.push({ id, title, note: notes(goal.text).reworded });
    }
  }
  // A goal the user deleted from the card leaves no item behind: its node goes too.
  const kept = new Set(brief.items.map(item => goalNote(item.id)));
  for (const task of tasks.values()) {
    if (task.parent === null && task.status !== 'retired' && /^Task brief G\d+$/u.test(task.description) && !kept.has(task.description)) patches.push(retire(task.id, task.title));
  }
  return patches;
}

/** The goal node a model's timeline_tasks call would change, or a new root it would add; undefined when the call only works under the goals. */
export function goalEdit(tree, brief, args) {
  const tasks = new Map(tree.tasks.map(task => [task.id, task]));
  const goals = new Set(brief.items.filter(item => item.section === 'goal' && item.basis === 'confirmed').map(item => goalTask(item.id)));
  for (const patch of Array.isArray(args?.tasks) ? args.tasks : []) {
    const task = tasks.get(patch?.id);
    if (task === undefined) {
      if (patch?.parent === undefined || patch.parent === null) return String(patch?.id ?? 'a new root');
    } else if (goals.has(task.id) && ((typeof patch.title === 'string' && patch.title.trim() !== task.title)
      || (patch.parent !== undefined && patch.parent !== null) || patch.status === 'retired')) {
      return task.id;
    }
  }
  return undefined;
}

/** The brief's tree first, then the selected one: where a task id named on a card is looked up. */
function treesOf({ ctx, brief }, session) {
  const view = ctx === undefined ? undefined : timelineFor(ctx, session)?.stateOf(session).view;
  if (view === undefined) return [];
  const state = brief?.(session);
  return [state && briefTree(view, state), view.trees.find(tree => tree.id === view.activeTreeId)].filter(Boolean);
}

/** One task of those trees, with its live children. */
function taskOf(runtime, session, id) {
  for (const tree of treesOf(runtime, session)) {
    const task = tree.tasks.find(row => row.id === id);
    if (task !== undefined) return { task, children: tree.tasks.filter(row => row.parent === id && row.status !== 'retired'), tasks: tree.tasks };
  }
  return undefined;
}

/** A task's share done: a leaf by its units, a group by its children's weights. */
export function progressOf(tasks, task) {
  if (task.status === 'done') return 1;
  const children = tasks.filter(row => row.parent === task.id && row.status !== 'retired');
  if (children.length === 0) return task.done[1] > 0 ? task.done[0] / task.done[1] : 0;
  const weight = children.reduce((sum, row) => sum + row.timeShare, 0);
  return weight > 0 ? children.reduce((sum, row) => sum + row.timeShare * progressOf(tasks, row), 0) / weight : 0;
}

const STEP = { done: 'done', active: 'active', blocked: 'failed' };

/**
 * Fill card blocks that name a Timeline task (`task: "g1"`) from the tree, and name the card's task
 * in its subtitle. Without Timeline, or for an unknown task, the arguments stay as written and the
 * block is read as usual.
 */
export function withTasks(args, session, runtime = timelineRuntime) {
  if (runtime.ctx === undefined || (!Array.isArray(args?.blocks) && typeof args?.task !== 'string')) return args;
  const lookup = id => typeof id === 'string' ? taskOf(runtime, session, id.trim()) : undefined;
  const blocks = Array.isArray(args.blocks) ? args.blocks.map(block => {
    const found = (block?.type === 'progress' || block?.type === 'steps') ? lookup(block.task) : undefined;
    if (found === undefined) return block;
    const { task: _task, ...rest } = block;
    const rows = (found.children.length > 0 ? found.children : [found.task]).slice(0, block.type === 'steps' ? 8 : 6);
    return { ...rest, items: rows.map(row => block.type === 'steps'
      ? { label: clip(row.title, 80), state: STEP[row.status] ?? 'todo' }
      : { label: clip(row.title, 80), value: Math.round(progressOf(found.tasks, row) * 100) }) };
  }) : args.blocks;
  const named = lookup(args.task)?.task;
  const { task: _task, ...rest } = args;
  return { ...rest, ...(blocks === undefined ? {} : { blocks }),
    ...(named === undefined ? {} : { subtitle: named.title + (typeof args.subtitle === 'string' && args.subtitle.trim() ? ' · ' + args.subtitle.trim() : '') }) };
}

/** The line Timeline's worker guidance expects in an assignment: `Timeline: tree=<id>; tasks=<ids>`. */
export function assignmentLine(session, tasks, runtime = timelineRuntime) {
  const ids = (Array.isArray(tasks) ? tasks : []).filter(id => typeof id === 'string' && id.trim()).map(id => id.trim());
  const [tree] = ids.length === 0 ? [] : treesOf(runtime, session);
  return tree === undefined ? undefined : `Timeline: tree=${tree.id}; tasks=${ids.join(',')}`;
}

/**
 * Install the bridge. Runs in a context that holds the `timeline`, `systemPrompt` and `tools` services, so it
 * comes and goes with Timeline.
 * @param readBrief - `session → brief`, the task brief's current state (undefined while it is off).
 */
export function installTimelineBridge(ctx, { readBrief, loadPipeline = () => importHost('@deepseek-ai/dsh-tools/pipeline') }) {
  const brief = session => { try { return readBrief(session); } catch { return undefined; } };
  Object.assign(timelineRuntime, { ctx, brief });
  ctx.effect(() => () => { if (timelineRuntime.ctx === ctx) Object.assign(timelineRuntime, { ctx: undefined, brief: undefined }); });

  ctx.systemPrompt.section({ name: 'deep-ptc:timeline', order: 10198.5, interpolate: false,
    text: ({ agent }) => timelineFor(ctx, agent?.session) && brief(agent.session) ? TIMELINE_GUIDANCE : '' });

  // Brief → tree: Timeline's own tool writes the change, so the tree is validated and recorded the way
  // the model's edits are. One sync at a time per conversation; one that finds no live agent waits for
  // the agent's next step.
  let calls = 0;
  const run = async (agent, name, args) => {
    const { results } = await executeBindings(ctx, { agent, signal: AbortSignal.timeout(SYNC_TIMEOUT_MS), calls: [{
      type: 'tool-call', id: SYNC_CALL + Date.now().toString(36) + '-' + ++calls, name, arguments: JSON.stringify(args),
    }] }, await loadPipeline());
    const result = results[0]?.result;
    if (result === undefined || result.isError) throw new Error(result?.error?.message ?? name + ' returned no result');
  };
  const waiting = new WeakSet();
  async function sync(session) {
    const timeline = timelineFor(ctx, session), state = brief(session);
    if (timeline === undefined || state === undefined) return;
    let tree = briefTree(timeline.stateOf(session).view, state);
    const patches = goalPatches(state, tree);
    if (patches.length === 0) return;
    const agent = ctx.get('agents')?.get?.(session.id);
    if (agent === undefined) { waiting.add(session); return; }
    if (tree === undefined) {
      await run(agent, 'timeline_tree', { action: 'start', title: clip(taskTitle(state), 120), description: treeMark(state) });
      tree = briefTree(timeline.stateOf(session).view, state);
      if (tree === undefined) throw new Error('the brief\'s tree was not created');
    }
    await run(agent, 'timeline_tasks', { tree: tree.id, tasks: patches });
  }
  const queue = new WeakMap();
  const schedule = session => {
    const next = (queue.get(session) ?? Promise.resolve()).then(() => sync(session))
      .catch(error => ctx.logger?.warn?.('Deep PTC: the task tree did not follow the brief (%s)', error.message));
    queue.set(session, next);
  };
  ctx.on('session/event', (session, event) => { if (event?.type === BRIEF_EVENT) schedule(session); });
  ctx.on('agent/pre-step', (payload, next) => {
    const session = payload?.agent?.session;
    if (session !== undefined && waiting.delete(session)) schedule(session);
    return next();
  });

  // Tree → brief: the model's edits to goal nodes go through the brief's cards instead.
  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name !== 'timeline_tasks' || String(exec.callId ?? '').startsWith(SYNC_CALL)) return next();
    const session = exec.agent?.session, timeline = timelineFor(ctx, session), state = timeline && brief(session);
    if (state === undefined) return next();
    const view = timeline.stateOf(session).view, tree = briefTree(view, state);
    const target = typeof exec.arguments?.tree === 'string' ? exec.arguments.tree : view.activeTreeId;
    const edit = tree !== undefined && tree.id === target ? goalEdit(tree, state, exec.arguments) : undefined;
    return edit === undefined ? next() : { kind: 'deny', reason: `${edit}: ${GOAL_EDIT_REFUSED}` };
  });
}
