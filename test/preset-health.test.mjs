import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDiagnosis } from '../lib/preset/preset-health.mjs';
import { deriveDeepPtc, presetDescription, PRESET_META } from '../lib/preset/model.mjs';
import { assertDerivation } from '../scripts/check.mjs';
import { settingsOf } from '../lib/core/settings.mjs';
import snapshot from '../lib/preset/preset.json' with { type: 'json' };

const flatten = rows => rows.flatMap(row => row?.group === true ? flatten(row.config ?? []) : [row]);

test('only failed rows count against the preset; waiting rows are kept', () => {
  assert.deepEqual(classifyDiagnosis(undefined), { failed: [], pending: [] });
  const waiting = 'reachability (dsh-deep-ptc-mode/guard): waiting for tools, systemPrompt';
  assert.deepEqual(classifyDiagnosis(waiting), { failed: [], pending: [waiting] });
  const failed = 'tool-jobs (dsh-deep-ptc-mode/jobs-tool): Cannot find module x';
  const never = 'execution (cordis:group): never started';
  assert.deepEqual(classifyDiagnosis(`${failed}\n${waiting}\r\n${never}\n`), { failed: [failed, never], pending: [waiting] });
});

test('the published name and description are language-neutral status text', () => {
  assert.equal(PRESET_META.name, 'Deep PTC');
  assert.equal(presetDescription({ kind: 'environment', environment: 'powershell' }), 'Deep PTC · PowerShell');
  assert.equal(presetDescription({ kind: 'environment', environment: 'wsl', distribution: 'Ubuntu' }), 'Deep PTC · WSL (Ubuntu)');
  assert.equal(presetDescription({ kind: 'environment', environment: 'zsh', distribution: 'Ubuntu' }), 'Deep PTC · Zsh');
  assert.equal(presetDescription({ kind: 'official' }), 'Deep PTC · 官方 Shell Official shell');
  assert.equal(presetDescription({ kind: 'safe' }), 'Deep PTC · 安全模式 Safe mode');
  assert.equal(presetDescription({ kind: 'safe', reason: ' a\n b ' }), 'Deep PTC · 安全模式 Safe mode: a b');
  assert.ok(presetDescription({ kind: 'safe', reason: 'x'.repeat(900) }).length < 450);
});

test('safe mode publishes its reason', () => {
  const { preset } = deriveDeepPtc(snapshot, { environment: 'powershell', safeMode: true, safeModeReason: 'tool-jobs (m): boom' }, 'win32');
  assert.equal(preset.description, 'Deep PTC · 安全模式 Safe mode: tool-jobs (m): boom');
});

test('schedule, todo and document stay disabled by default without touching core rows', () => {
  const { preset } = deriveDeepPtc(snapshot, { environment: 'powershell' }, 'win32');
  const rows = new Map(preset.plugins.map(row => [row.id, row]));
  for (const id of ['tool-schedule', 'tool-todo', 'tool-document']) {
    assert.equal(rows.get(id)?.disabled, true, `${id} is off by default`);
  }
  const original = new Map(snapshot.plugins.map(row => [row.id, row]));
  for (const id of ['delegation', 'tool-fs']) {
    assert.deepEqual(rows.get(id), original.get(id), `${id} keeps its official declaration`);
  }
  assert.ok(flatten(preset.plugins).some(row => row.name === 'dsh-deep-ptc-mode/terminal'), 'the selected shell row is still published');
  assert.deepEqual(rows.get('tool-todo')?.config, { allowParallelInProgress: true }, 'the disabled row keeps its config');
});

test('an explicit row list restores the default rows and disables another one', () => {
  const { preset } = deriveDeepPtc(snapshot, {
    environment: 'powershell', disabledToolRows: ['tool-web'],
  }, 'win32');
  const rows = new Map(preset.plugins.map(row => [row.id, row]));
  for (const id of ['tool-schedule', 'tool-todo', 'tool-document']) {
    assert.equal(rows.get(id)?.disabled, undefined, `${id} is on when it leaves the list`);
  }
  assert.equal(rows.get('tool-web')?.disabled, true, 'a custom row is disabled');
  assert.deepEqual(rows.get('tool-web')?.config, { fetch: true, searchTimeoutMs: 60000 }, 'the custom row keeps its config');
  assert.equal(rows.get('tool-todo')?.disabled, undefined);
});

test('the derivation checker holds a custom row list and a disabled core shell', () => {
  const custom = deriveDeepPtc(snapshot, { environment: 'powershell', disabledToolRows: ['tool-web'] }, 'win32').preset;
  assertDerivation(snapshot, custom, { environment: 'powershell', platform: 'win32', disabledToolRows: ['tool-web'] });
  const core = deriveDeepPtc(snapshot, { environment: 'powershell', disabledToolRows: ['tool-pwsh'] }, 'win32').preset;
  assertDerivation(snapshot, core, { environment: 'powershell', platform: 'win32', disabledToolRows: ['tool-pwsh'] });
});

test('the tool manager lists reach the preset settings, normalized', () => {
  const values = {
    environment: 'powershell', wslDistribution: '', shellExecutable: '', foregroundSeconds: 30,
    toolCompatibility: true, toolPreferences: [], compactToolCatalog: true, disabledShellTools: [], toolOverrides: [],
    conversationCards: true, questionCards: true, taskSystem: true,
    disabledToolRows: ['tool-web', 'tool-web', '', 'tool-schedule'],
    disabledTools: ['web_fetch', 'web_fetch', 'run_code', '', 'read'],
  };
  const config = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => value }]));
  config.surface = { get: () => 'desktop' };
  const settings = settingsOf({ logger: { warn() {} } }, config);
  assert.deepEqual(settings.disabledToolRows, ['tool-schedule', 'tool-web']);
  assert.deepEqual(settings.disabledTools, ['read', 'web_fetch'], 'sorted, deduplicated, and without run_code');
});

test('disabledTools reaches the preset as silent tool-overrides config', () => {
  const { preset } = deriveDeepPtc(snapshot, {
    environment: 'powershell', disabledToolRows: [], disabledTools: ['web_fetch'],
  }, 'win32');
  const row = preset.plugins.find(candidate => candidate.id === 'tool-overrides');
  assert.deepEqual(row?.config, { overrides: [], disabled: ['web_fetch'] });
  assert.equal(preset.plugins.find(candidate => candidate.id === 'tool-web')?.disabled, undefined,
    'a tool-level disable leaves the whole row loaded');
});

test('a disabled shell row maps to the execution terminal and its environment note', () => {
  const { preset } = deriveDeepPtc(snapshot, {
    environment: 'powershell', disabledToolRows: ['tool-pwsh'],
  }, 'win32');
  const group = preset.plugins.find(row => row.group === true && row.isolate?.shell === true);
  const terminal = group.config.find(row => row.name === 'dsh-deep-ptc-mode/terminal');
  assert.equal(terminal.disabled, true);
  assert.equal(group.config.find(row => row.id === 'execution-instructions').config.shellToolHidden, true);
});
