import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import React from 'react';
import Renderer, { act } from 'react-test-renderer';

function fixture({ subagentDirect = true } = {}) {
  let plugin;
  const slots = new Map();
  const listeners = new Set();
  let snapshot = { status: 'ready', writable: true, revision: 1, value: { subagentDirect } };
  const form = {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async mutate(ops) {
      const value = { ...snapshot.value };
      for (const op of ops) value[op.path[0]] = op.value;
      snapshot = { ...snapshot, revision: snapshot.revision + 1, value };
      for (const listener of listeners) listener();
      return true;
    },
  };
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: definition => { plugin = definition.factory(() => React); } } },
  });
  const ctx = {
    locale: { bind: () => key => key, register() {} }, effect: fn => fn(),
    configForms: { get: () => form, whileServed: () => {} },
    slots: { inject: (_, callback) => callback(), register: (slot, render) => {
      const key = slot.name + '#' + (slot.id ?? slot.key);
      slots.set(key, { slot, render }); return () => slots.delete(key);
    } },
  };
  ctx.inject = (deps, callback) => callback(ctx);
  ctx.plugin = { on: () => {} };
  ctx.uiConversation = { events: { register() {} } };
  plugin.apply(ctx);
  return { slots, form };
}

const delegated = { delegated: true };
const renderNote = (f, projection = delegated) => React.createElement(f.slots.get('conversation.input.dock#deep-ptc-direct').render,
  { useProjection: key => key === 'deepPtcCards' ? projection : undefined });

test('the direct-chat note uses composer alignment classes, not raw padding', async () => {
  const f = fixture();
  let view;
  await act(async () => { view = Renderer.create(renderNote(f)); });
  try {
    const note = view.root.findAll(node => node.props.className === 'dpt-direct');
    assert.equal(note.length, 1);
    const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8');
    const rule = css.match(/\.dpt-direct\{([^}]*)\}/u);
    assert.ok(rule, 'the alignment rule is defined in source styles');
    assert.match(rule[1], /--dsh-composer-side-clearance/u);
    assert.match(rule[1], /--dsh-composer-dock-inset/u);
    assert.doesNotMatch(rule[1], /padding:6px 14px/u, 'the old hard-coded left padding is gone');
  } finally { await act(async () => view.unmount()); }
});

test('the subagentDirect switch hides and restores the note without touching direct chat', async () => {
  const f = fixture({ subagentDirect: true });
  let view;
  await act(async () => { view = Renderer.create(renderNote(f)); });
  try {
    assert.equal(view.root.findAll(node => node.props.className === 'dpt-direct').length, 1, 'shown by default');
    await act(async () => { await f.form.mutate([{ path: ['subagentDirect'], value: false }]); });
    assert.equal(view.root.findAll(node => node.props.className === 'dpt-direct').length, 0, 'hidden after the switch is off');
    await act(async () => { await f.form.mutate([{ path: ['subagentDirect'], value: true }]); });
    assert.equal(view.root.findAll(node => node.props.className === 'dpt-direct').length, 1, 'restored after the switch is on');
    assert.equal(view.root.findAll(node => node.props.className === 'dpt-direct').length, 1);
  } finally { await act(async () => view.unmount()); }
});
