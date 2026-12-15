import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseOfficialPreset } from '../lib/preset/upstream.mjs';
import { buildToolInventory, shellRowFor } from '../lib/tools/tool-routes.mjs';

const upstream = parseOfficialPreset(readFileSync(new URL('./fixtures/ptc-0.3.0-rc.1.patch.yml', import.meta.url), 'utf8'));
const rows = [];
const walk = list => { for (const row of list) { if (row.group === true) walk(row.config ?? []); else rows.push(row); } };
walk(upstream.plugins);

const scanMap = new Map([
  ['@deepseek-ai/dsh-tool-bash', ['bash']],
  ['@deepseek-ai/dsh-tool-pwsh', ['pwsh']],
  ['@deepseek-ai/dsh-tool-fs', ['read', 'write', 'edit', 'apply_patch', 'read_image']],
  ['@deepseek-ai/dsh-tool-fs-search', ['glob', 'grep']],
  ['@deepseek-ai/dsh-tool-jobs', ['job_output', 'job_list', 'job_kill']],
  ['@deepseek-ai/dsh-tool-schedule', ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']],
  ['@deepseek-ai/dsh-tool-skill', ['skill']],
  ['@deepseek-ai/dsh-tool-goal', ['get_goal', 'create_goal', 'update_goal']],
  ['@deepseek-ai/dsh-plan-mode', ['exit_plan_mode']],
  ['@deepseek-ai/dsh-tool-subagent-control', ['send_message', 'list_agents', 'wait_agent', 'interrupt_agent']],
  ['@deepseek-ai/dsh-tool-subagent', ['subagent', 'list_subagent_models']],
  ['@deepseek-ai/dsh-tool-workflow', ['workflow']],
  ['@deepseek-ai/dsh-tool-ask-user', ['ask_user_question']],
  ['@deepseek-ai/dsh-tool-todo', ['todo_write']],
  ['@deepseek-ai/dsh-tool-web', ['web_fetch', 'web_search']],
  ['@deepseek-ai/dsh-tool-document', ['document_render', 'document_convert', 'document_recalculate']],
  ['@deepseek-ai/dsh-plugin-manager/tools', ['plugin_manager']],
  ['@deepseek-ai/dsh-plugin-market/tools', ['plugin_market']],
  ['@deepseek-ai/dsh-tool-present', ['present']],
]);

const build = (overrides = {}) => buildToolInventory({
  rows,
  scan: module => scanMap.get(module) ?? [],
  shellRowId: 'tool-pwsh',
  disabledToolRows: ['tool-schedule', 'tool-todo', 'tool-document'],
  allTools: [
    { name: 'profile_probe', description: 'third party' },
    { name: 'mcp__files__read', description: 'read a file' },
    { name: 'mcp__files__load_tools', description: 'load' },
    { name: 'ui_card', description: 'own' },
    { name: 'run_code', description: 'own' },
    { name: 'web_fetch', description: 'an official name must not leak into the plugin group' },
  ],
  providerOf: name => name === 'profile_probe' ? '@third/party' : '',
  ...overrides,
});

test('official rows exclude non-tool rows, literal-disabled rows, the PTC root and replaced rows', () => {
  const { official } = build();
  const ids = new Set(official.map(row => row.id));
  for (const id of ['persona', 'agent-instructions', 'time-context', 'skill-filesystem', 'command-goal',
    'compaction-basic', 'command-compact', 'tool-result-pruner', 'workflow-ptc',
    'tool-registry-ptc', 'tool-skill', 'tool-workflow', 'tool-plugin-market', 'tool-bash',
    'tool-ask-user', 'tool-goal']) {
    assert.equal(ids.has(id), false, `${id} must not be listed`);
  }
  assert.ok(ids.has('tool-fs') && ids.has('tool-web') && ids.has('tool-jobs'));
  assert.ok(!official.some(row => row.tools.some(tool => tool.name === 'run_code')));
});

test('core rows and the current shell are marked, and a disabled row keeps its scanned names', () => {
  const { official } = build();
  const byId = new Map(official.map(row => [row.id, row]));
  for (const id of ['tool-fs', 'tool-fs-search', 'tool-pwsh', 'tool-jobs']) assert.equal(byId.get(id)?.core, true, id);
  assert.equal(byId.get('tool-web')?.core, false);
  assert.equal(byId.get('tool-schedule')?.disabled, true);
  assert.deepEqual(byId.get('tool-schedule')?.tools.map(tool => tool.name),
    ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view']);
  assert.equal(shellRowFor('powershell', 'win32'), 'tool-pwsh');
  assert.equal(shellRowFor('wsl', 'win32'), 'tool-bash');
});

test('row config corrects conditional tool names', () => {
  const { official } = build();
  const byId = new Map(official.map(row => [row.id, row]));
  assert.deepEqual(byId.get('tool-subagent')?.tools.map(tool => tool.name), ['list_subagent_models', 'subagent']);
  assert.deepEqual(byId.get('tool-subagent-fork')?.tools.map(tool => tool.name), ['subagent_fork']);
  assert.deepEqual(byId.get('tool-subagent-control')?.tools.map(tool => tool.name),
    ['list_agents', 'send_message', 'wait_agent'], 'interrupt: false removes interrupt_agent');
  assert.equal(byId.get('tool-fs')?.tools.some(tool => tool.name === 'read_image'), false,
    'no attachments service means no read_image');
});

test('the question and goal rows return when their Deep PTC replacements are off', () => {
  const { official } = build({ questions: false, tasks: false });
  const ids = new Set(official.map(row => row.id));
  assert.ok(ids.has('tool-ask-user'));
  assert.ok(ids.has('tool-goal'));
});

test('third-party and MCP groups exclude official and Deep PTC tools, and hide on-demand sub-tools', () => {
  const { thirdParty, mcp } = build();
  assert.deepEqual(thirdParty.map(group => group.provider), ['@third/party']);
  assert.deepEqual(thirdParty[0].tools.map(tool => tool.name), ['profile_probe']);
  const files = mcp.find(group => group.server === 'files');
  assert.equal(files?.onDemand, true);
  assert.deepEqual(files?.tools.map(tool => tool.name), ['mcp__files__load_tools']);
});

test('the response carries the current disabled lists', () => {
  const { state } = build({ disabledTools: ['web_fetch'] });
  assert.deepEqual(state, { disabledToolRows: ['tool-document', 'tool-schedule', 'tool-todo'], disabledTools: ['web_fetch'] });
});