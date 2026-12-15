import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolToggles } from '../src/client/tool-toggles.js';

const { toggleRow, toggleTool, toggleTools, isOfficialDefault, officialDefaults } = createToolToggles();
const state = (rows = [], tools = []) => ({ disabledToolRows: rows, disabledTools: tools });

test('a row switch loads or unloads the row and clears its tool entries', () => {
  assert.deepEqual(toggleRow(state([], ['web_fetch']), 'tool-web', ['web_fetch', 'web_search'], false),
    { disabledToolRows: ['tool-web'], disabledTools: [] });
  assert.deepEqual(toggleRow(state(['tool-web', 'tool-fs'], ['read']), 'tool-web', ['web_fetch', 'web_search'], true),
    { disabledToolRows: ['tool-fs'], disabledTools: ['read'] });
});

test('turning one tool on inside a disabled row loads it and hides its siblings', () => {
  assert.deepEqual(toggleTool(state(['tool-web'], []), {
    rowId: 'tool-web', toolName: 'web_fetch', rowToolNames: ['web_fetch', 'web_search'], on: true,
  }), { disabledToolRows: [], disabledTools: ['web_search'] });
});

test('turning the last visible tool off auto-escalates the whole row', () => {
  assert.deepEqual(toggleTool(state([], ['web_fetch']), {
    rowId: 'tool-web', toolName: 'web_search', rowToolNames: ['web_fetch', 'web_search'], on: false,
  }), { disabledToolRows: ['tool-web'], disabledTools: [] });
});

test('turning a tool off with a visible sibling stays tool-level', () => {
  assert.deepEqual(toggleTool(state([], []), {
    rowId: 'tool-web', toolName: 'web_search', rowToolNames: ['web_fetch', 'web_search'], on: false,
  }), { disabledToolRows: [], disabledTools: ['web_search'] });
});

test('a group switch only changes tool names', () => {
  assert.deepEqual(toggleTools(state(['tool-web'], ['mcp__fs__read']), ['mcp__fs__read', 'mcp__fs__write'], false),
    { disabledToolRows: ['tool-web'], disabledTools: ['mcp__fs__read', 'mcp__fs__write'] });
  assert.deepEqual(toggleTools(state([], ['mcp__fs__read']), ['mcp__fs__read'], true),
    { disabledToolRows: [], disabledTools: [] });
});

test('every kind of disable resets to two empty lists', () => {
  const disabled = [
    state(['tool-schedule'], []), // a whole row
    state([], ['web_fetch']), // a single ordinary tool
    state([], ['read']), // a core tool
    state(['tool-schedule'], ['read']), // both lists
  ];
  for (const current of disabled) {
    assert.equal(isOfficialDefault(current), false);
    assert.deepEqual(officialDefaults(), { disabledToolRows: [], disabledTools: [] });
  }
});

test('both lists empty is the official default state', () => {
  assert.equal(isOfficialDefault(state([], [])), true);
  assert.equal(isOfficialDefault(undefined), true);
  assert.equal(isOfficialDefault(state(['tool-schedule'], [])), false);
  assert.equal(isOfficialDefault(state([], ['read'])), false);
});