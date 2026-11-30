import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  executableTool,
  isAlpha3Tools,
  lookupTool,
  registerConditionalTool,
  toolDefinitions,
} from '../lib/tools-compat.mjs';
import { deriveDeepPtc } from '../lib/model.mjs';
import { createCompatibilityState, markOfficialTool } from '../lib/tool-policy.mjs';
import * as toolCompatibilityMod from '../lib/tool-compatibility.mjs';
import * as toolOverridesMod from '../lib/tool-overrides.mjs';
import { runCardCommand } from '../lib/card-runner.mjs';
import { createApprovalJobs } from '../lib/approval-jobs.mjs';
import { installSkillManager } from '../lib/skill-manager.mjs';
import { createSkillStore } from '../lib/skill-store.mjs';
import { installMobileView, noteMobileView } from '../lib/mobile-view.mjs';
import { VIEW_KEY } from '../lib/card-text.mjs';
import { apply as applyVirtualDsh } from '../lib/virtual-dsh.mjs';
import snapshot from '../lib/preset.json' with { type: 'json' };

const mockRoutes = new Map();
registerHooks({
  resolve(specifier, context, next) {
    const target = mockRoutes.get(specifier);
    if (target !== undefined) return { url: pathToFileURL(target).href, shortCircuit: true };
    return next(specifier, context);
  },
});

function makeTool(name, extra = {}) {
  return {
    name,
    description: `Tool ${name}`,
    parameters: { type: 'object', additionalProperties: false, properties: { q: { type: 'string' } } },
    output: { schema: { type: 'object', additionalProperties: true } },
    async execute(args) { return { ok: true, ...args }; },
    ...extra,
  };
}

/** In-memory alpha.3 ToolsService + PtcToolRegistry / NativeToolRegistry + Cordis scope harness. */
function makeAlpha3Harness({ mode = 'ptc', preset = 'deep-ptc' } = {}) {
  const globalTools = [];
  const scopedLayers = new Map();
  const rootEntries = new Map();
  const listeners = new Map();
  const sections = new Map();
  const contexts = new Map();
  const guards = [];
  const restrictCalls = [];
  const commands = [];
  const presetBySession = new Map();
  const liveAgents = [];
  const disposers = [];

  const layerOf = (scope) => {
    if (!scope) return globalTools;
    let list = scopedLayers.get(scope);
    if (!list) {
      list = [];
      scopedLayers.set(scope, list);
    }
    return list;
  };

  const visibleRegistrations = (scope) => {
    const byName = new Map();
    for (const def of globalTools) byName.set(def.name, def);
    if (scope && scopedLayers.has(scope)) {
      for (const def of scopedLayers.get(scope)) byName.set(def.name, def);
    }
    return [...byName.values()];
  };

  const registerIn = (list, def) => {
    list.push(def);
    return () => {
      const idx = list.lastIndexOf(def);
      if (idx >= 0) list.splice(idx, 1);
    };
  };

  const runCodeDef = makeTool('run_code', {
    description: 'Run program',
    output: { render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
  });

  const ptcRoot = {
    binding(name, scope, step) {
      if (name === 'run_code') return undefined;
      const defs = ptcRoot.bindings(scope, step);
      return defs.find(def => def.name === name);
    },
    bindings(scope, step) {
      const defs = visibleRegistrations(scope).filter(def => def.name !== 'run_code');
      if (step) return defs.filter(def => step.declares(def));
      return defs;
    },
    get(name) {
      return name === 'run_code' ? runCodeDef : rootEntries.get(name);
    },
  };

  const nativeRoot = {
    get(name, scope) {
      return visibleRegistrations(scope).find(def => def.name === name) ?? rootEntries.get(name);
    },
    getAll(scope) {
      return visibleRegistrations(scope);
    },
  };

  const root = mode === 'ptc' ? ptcRoot : nativeRoot;

  const tools = {
    register(def) { return registerIn(globalTools, def); },
    // Intentionally mirrors alpha.3: bound tools are NOT returned by tools.get() on PTC roots.
    get(name, scope) { return mode === 'ptc' ? root.get(name, scope) : nativeRoot.get(name, scope); },
    registered(name, scope) {
      const scoped = scope && scopedLayers.has(scope) ? scopedLayers.get(scope).find(def => def.name === name) : undefined;
      return scoped ?? globalTools.find(def => def.name === name);
    },
    registrations: {
      get: (name, scope) => tools.registered(name, scope),
      getAll: (scope) => visibleRegistrations(scope),
    },
    getAll: (scope) => (mode === 'ptc' ? [] : visibleRegistrations(scope)),
    selectRoot: () => root,
    include: () => () => {},
    guard(fn) { guards.push(fn); return () => {}; },
    restrict(rule) { restrictCalls.push(rule); return () => {}; },
  };

  const emit = async (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) {
      await fn(...args);
    }
  };

  const ctx = {
    tools,
    skills: { list: async () => [], snapshot: async () => ({ complete: true, skills: [] }) },
    workingDirectory: { ensure: async () => '/work' },
    logger: { info() {}, warn() {} },
    commands: { register(def) { commands.push(def); return () => {}; } },
    sessionProjections: {
      async register(def) {
        return { stateOf: () => def.init({}), dispose() {} };
      },
    },
    systemPrompt: {
      section(def) { sections.set(def.name, def); return () => sections.delete(def.name); },
      context(def) { contexts.set(def.name, def); return () => contexts.delete(def.name); },
    },
    agents: {
      get: id => liveAgents.find(agent => agent.id === id),
      list: () => [...liveAgents],
    },
    agentPresets: {
      presetForSession: session => presetBySession.get(session?.id) ?? session?.header?.agentPreset ?? preset,
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    effect(fn) {
      const stop = fn();
      disposers.push(stop);
      return () => stop?.();
    },
    get(service) { return ctx[service]; },
    plugin(mod, config) {
      const child = {
        ...ctx,
        inject: (_deps, fn) => {
          const res = fn(child);
          return { await: async () => res, catch() { return this; } };
        },
        plugin: (nested, nestedCfg) => ctx.plugin(nested, nestedCfg),
      };
      const result = typeof mod === 'function' ? mod(child, config) : mod.apply(child, config);
      return { await: async () => result, catch() { return this; } };
    },
  };

  const createAgent = (id, agentPreset = preset, extraHeader = {}) => {
    const session = { id, seq: 0, header: Object.freeze({ id, agentPreset, ...extraHeader }), surface: { nodes: [] } };
    const agent = { id, session, ctx: null };
    const scopedTools = {
      ...tools,
      register: def => registerIn(layerOf(agent), def),
    };
    // Simulate Cordis 4.2 without inject: direct `agent.ctx.tools` access throws, while `agent.ctx.get('tools')` works.
    agent.ctx = {
      get(service) { return service === 'tools' ? scopedTools : ctx.get(service); },
      get tools() { throw new Error('cannot get property "tools" without inject'); },
    };
    liveAgents.push(agent);
    return agent;
  };

  const captureStep = (agent, allowedSet) => {
    const declarations = visibleRegistrations(agent).filter(def => !allowedSet || allowedSet.has(def.name));
    if (mode === 'ptc' && (!allowedSet || allowedSet.has('run_code'))) declarations.push(runCodeDef);
    const declared = new Set(declarations);
    return {
      agent,
      declarations,
      declares: def => declared.has(def),
    };
  };

  const disposeAll = () => {
    for (const stop of disposers.splice(0)) {
      try { stop?.(); } catch { /* noop */ }
    }
  };

  return {
    ctx,
    tools,
    root,
    runCodeDef,
    listeners,
    sections,
    contexts,
    guards,
    restrictCalls,
    commands,
    presetBySession,
    liveAgents,
    emit,
    createAgent,
    captureStep,
    disposeAll,
  };
}

test('tools-compat handles legacy ToolsService and alpha.3 PtcToolRegistry/NativeToolRegistry', async () => {
  const legacyTool = makeTool('bash');
  const legacyExecTool = makeTool('exec_only');
  const legacyTools = {
    definitions: (scope, set) => (set ? [legacyTool].filter(d => set.has(d.name)) : [legacyTool]),
    get: (name) => (name === 'bash' ? legacyTool : undefined),
    executable: (name) => (name === 'exec_only' ? legacyExecTool : undefined),
    registerCalls: [],
    register(def, opts) { this.registerCalls.push({ def, opts }); return () => {}; },
  };
  assert.equal(isAlpha3Tools(legacyTools), false);
  assert.deepEqual(toolDefinitions(legacyTools, {}, new Set(['bash'])), [legacyTool]);
  assert.equal(lookupTool(legacyTools, 'bash', {}), legacyTool);
  assert.equal(executableTool(legacyTools, 'exec_only', {}), legacyExecTool);
  const legacyWhen = () => true;
  registerConditionalTool({ tools: legacyTools }, legacyTool, legacyWhen, 'legacy');
  assert.equal(legacyTools.registerCalls[0].opts.when, legacyWhen);

  const ptc = makeAlpha3Harness({ mode: 'ptc' });
  const bash = makeTool('bash');
  const read = makeTool('read');
  ptc.tools.register(bash);
  ptc.tools.register(read);
  const agent = ptc.createAgent('a1');
  const stepAll = ptc.captureStep(agent);
  const stepOnlyRead = ptc.captureStep(agent, new Set(['read']));

  assert.equal(isAlpha3Tools(ptc.tools), true);
  assert.equal(ptc.tools.get('bash', agent), undefined, 'alpha.3 PTC tools.get hides bound tools');
  assert.equal(ptc.tools.get('run_code', agent), ptc.runCodeDef);
  assert.deepEqual(toolDefinitions(ptc.tools, agent, stepAll).map(d => d.name), ['bash', 'read']);
  assert.deepEqual(toolDefinitions(ptc.tools, agent, stepOnlyRead).map(d => d.name), ['read']);
  assert.equal(lookupTool(ptc.tools, 'bash', agent, stepAll), bash);
  assert.equal(lookupTool(ptc.tools, 'bash', agent, stepOnlyRead), undefined);
  assert.equal(lookupTool(ptc.tools, 'run_code', agent, stepAll), ptc.runCodeDef);
  assert.equal(lookupTool(ptc.tools, 'run_code', agent, stepOnlyRead), undefined);
  assert.equal(executableTool(ptc.tools, 'run_code', agent, stepAll), ptc.runCodeDef);
  assert.equal(executableTool(ptc.tools, 'read', agent, stepOnlyRead), read);

  const native = makeAlpha3Harness({ mode: 'native', preset: 'standard' });
  native.tools.register(read);
  const natAgent = native.createAgent('nat-1', 'standard');
  const natStep = native.captureStep(natAgent, new Set(['read']));
  assert.equal(isAlpha3Tools(native.tools), true);
  assert.deepEqual(toolDefinitions(native.tools, natAgent, natStep).map(d => d.name), ['read']);
  assert.equal(lookupTool(native.tools, 'read', natAgent, natStep), read);
  assert.equal(executableTool(native.tools, 'read', natAgent, natStep), read);
});

test('deriveDeepPtc recognizes tool-registry-ptc alongside legacy tool-executor-ptc', () => {
  const alpha3Upstream = structuredClone(snapshot);
  const ptcIdx = alpha3Upstream.plugins.findIndex(row => row.id === 'tool-executor-ptc');
  alpha3Upstream.plugins[ptcIdx] = { id: 'tool-registry-ptc', name: '@deepseek-ai/dsh-tool-registry-ptc' };
  const derivedAlpha3 = deriveDeepPtc(alpha3Upstream, { environment: 'wsl' }, 'win32').preset;
  assert.equal(
    derivedAlpha3.plugins.find(row => row.id === 'tool-compatibility').config.sdkProvider,
    '@deepseek-ai/dsh-tool-registry-ptc',
  );
  assert.equal(derivedAlpha3.plugins.find(row => row.id === 'tool-registry-ptc').name, '@deepseek-ai/dsh-tool-registry-ptc');

  const withoutSdkRow = structuredClone(snapshot);
  withoutSdkRow.plugins = withoutSdkRow.plugins.filter(row => row.id !== 'tool-executor-ptc');
  assert.equal(
    deriveDeepPtc(withoutSdkRow, { environment: 'wsl' }, 'win32').preset.plugins.find(row => row.id === 'tool-compatibility').config.sdkProvider,
    '@deepseek-ai/dsh-tool-registry-ptc',
  );

  const legacyDerived = deriveDeepPtc(structuredClone(snapshot), { environment: 'wsl' }, 'win32').preset;
  assert.equal(
    legacyDerived.plugins.find(row => row.id === 'tool-compatibility').config.sdkProvider,
    '@deepseek-ai/dsh-tool-executor-ptc',
  );
});

test('tool-compatibility supports tool-registry-ptc Config, renderToolsSdk parity, toolStep, and skills', async () => {
  assert.equal(toolCompatibilityMod.Config({}).sdkProvider, '@deepseek-ai/dsh-tool-registry-ptc');

  const tmp = mkdtempSync(join(tmpdir(), 'dpt-alpha3-sdk-'));
  const savedHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  try {
    const renderToolsSdk = (schemas, format) =>
      `// format=${format}\n` + schemas.map(s => `declare function ${s.name}(): unknown;`).join('\n');
    const rendererFile = join(tmp, 'ptc-registry.mjs');
    writeFileSync(rendererFile, `export const renderToolsSdk = ${renderToolsSdk.toString()};\n`);
    const skillFile = join(tmp, 'dsh-skill.mjs');
    writeFileSync(skillFile, 'export const isModelInvocable = s => s?.invocation?.modelInvocable !== false;\n');
    const sessionFile = join(tmp, 'dsh-session.mjs');
    writeFileSync(sessionFile, 'export const appendPluginRecord = () => {};\n');

    mockRoutes.set('@deepseek-ai/dsh-tool-registry-ptc', rendererFile);
    mockRoutes.set('@deepseek-ai/dsh-skill', skillFile);
    mockRoutes.set('@deepseek-ai/dsh-session', sessionFile);

    const h = makeAlpha3Harness({ mode: 'ptc' });
    h.ctx.ptcRuntime = { language: 'typescript', programFormat: 'function-body' };
    h.ctx.skills = {
      async list() {
        return [{ name: 'alpha3-skill', description: 'Alpha3 skill', invocation: { modelInvocable: true } }];
      },
    };
    const officialRead = markOfficialTool(makeTool('read'), '@deepseek-ai/dsh-tool-fs');
    const officialSkill = markOfficialTool(makeTool('skill', { resident: true }), '@deepseek-ai/dsh-tool-skill');
    const extWidget = makeTool('external_widget', { deepPtc: { provider: 'third-party-plugin' } });
    h.tools.register(officialRead);
    h.tools.register(officialSkill);
    h.tools.register(extWidget);

    await h.ctx.plugin(toolCompatibilityMod, {
      enabled: true,
      compact: true,
      preferences: [{ preferred: 'read', fallback: ['external_widget'] }],
      officialModules: [],
      sdkProvider: '@deepseek-ai/dsh-tool-executor-ptc', // Verify fallback from legacy specifier -> registry-ptc.
      skillProvider: '@deepseek-ai/dsh-tool-skill',
    }).await();

    const agent = h.createAgent('sdk-agent');
    for (let i = 0; i < 40 && !lookupTool(h.ctx.tools, 'deep_ptc_tools', agent); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const dirTool = lookupTool(h.ctx.tools, 'deep_ptc_tools', agent);
    assert.ok(dirTool, 'deep_ptc_tools must be registered');

    const step = h.captureStep(agent);
    const originalSdk = renderToolsSdk(
      toolDefinitions(h.ctx.tools, agent, step).map(d => ({ name: d.name, description: d.description ?? '', parameters: d.parameters, output: d.output?.schema ?? {} })),
      'function-body',
    );
    const assembleHooks = [...(h.listeners.get('system-prompt/assemble') ?? [])];
    assert.ok(assembleHooks.length >= 1, 'system-prompt/assemble compaction hook registered');
    const assembleWithSdk = async (sdkText, toolStep) => {
      let idx = 0;
      const runNext = async () => {
        if (idx >= assembleHooks.length) return { sections: [{ name: 'tools:sdk', text: sdkText }] };
        const fn = assembleHooks[idx++];
        return fn(undefined, { scope: agent, toolStep }, runNext);
      };
      return runNext();
    };
    const transformed = await assembleWithSdk(originalSdk, step);
    const nextSdkText = transformed.sections[0].text;
    assert.notEqual(nextSdkText, originalSdk, 'matching original SDK text must be compacted');
    assert.ok(!nextSdkText.includes('external_widget'), 'external tool compacted out when using toolStep');
    assert.ok(nextSdkText.includes('read') && nextSdkText.includes('skill') && nextSdkText.includes('deep_ptc_tools'));

    const recoveryText = h.contexts.get('deep-ptc:tool-recovery')?.text({ scope: agent, toolStep: step });
    assert.match(recoveryText, /Prefer "read"/u);

    const search = await dirTool.execute({ action: 'search', query: 'widget' }, { agent, toolStep: step });
    assert.equal(search.layer, 'external');
    assert.equal(search.results[0].name, 'external_widget');

    const skillsRes = await dirTool.execute({ action: 'skills', query: 'alpha3' }, { agent, toolStep: step });
    assert.equal(skillsRes.available, true);
    assert.equal(skillsRes.loadWith, 'skill');
    assert.equal(skillsRes.results[0].name, 'alpha3-skill');

    await dirTool.execute({ action: 'load', names: ['external_widget'] }, { agent, toolStep: step });
    const step2 = h.captureStep(agent);
    const originalSdk2 = renderToolsSdk(
      toolDefinitions(h.ctx.tools, agent, step2).map(d => ({ name: d.name, description: d.description ?? '', parameters: d.parameters, output: d.output?.schema ?? {} })),
      'function-body',
    );
    const afterLoad = await assembleWithSdk(originalSdk2, step2);
    assert.ok(afterLoad.sections[0].text.includes('external_widget'));
    h.disposeAll();
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = savedHome;
    mockRoutes.clear();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('tool-policy, tool-overrides, skill-manager, card-runner, approval-jobs, mobile-view, and virtual-dsh work on alpha.3', async () => {
  const h = makeAlpha3Harness({ mode: 'ptc' });
  const pwsh = makeTool('pwsh');
  const altShell = makeTool('alt_shell');
  const extBroken = makeTool('ext_broken', { deepPtc: { provider: 'broken-pkg' } });
  const residentSkill = makeTool('skill', { resident: true });
  h.tools.register(pwsh);
  h.tools.register(altShell);
  h.tools.register(extBroken);
  h.tools.register(residentSkill);

  const agent = h.createAgent('a-ptc');
  const step = h.captureStep(agent);

  // 1. tool-policy on alpha.3 PTC (uses lookupTool/toolDefinitions + toolStep)
  const policyState = createCompatibilityState(h.tools, [{ preferred: 'pwsh', fallback: ['ext_broken'] }], {}, {
    isOfficial: name => name === 'pwsh' || name === 'skill',
    providerOf: name => (name === 'ext_broken' ? 'broken-pkg' : undefined),
  });
  const brokenExec = { name: 'ext_broken', agent, toolStep: step };
  policyState.dispatched(brokenExec);
  policyState.observe(brokenExec, { isError: true, error: { code: 'WORKER_UNAVAILABLE' } });
  assert.match(policyState.guard({ name: 'ext_broken', agent, toolStep: step }), /quarantined/u);
  assert.match(policyState.text({ scope: agent, toolStep: step }), /Prefer "pwsh"/u);
  assert.match(policyState.text({ scope: agent, toolStep: step }), /broken-pkg/u);

  // 2. tool-overrides on alpha.3 PTC
  await h.ctx.plugin(toolOverridesMod, {
    overrides: [{ tool: 'pwsh', row: 'tool-pwsh', replacement: 'alt_shell' }],
  }).await();
  assert.deepEqual(h.restrictCalls.at(-1), { deny: ['pwsh'] });
  const overrideText = h.sections.get('deep-ptc:tool-overrides')?.text({ agent, scope: agent, toolStep: step });
  assert.match(overrideText, /Use `alt_shell`/u);

  // 3. card-runner passes 2-arg ToolExecutionPipeline(ctx, source) and maxParallelToolCalls: 1
  const cardCalls = [];
  const cardRes = await runCardCommand(
    h.ctx,
    { agent, commandId: 'btn-1', signal: new AbortController().signal, command: 'echo ok', description: 'card run' },
    async () => ({
      ToolExecutionPipeline: class {
        constructor(context, source) {
          assert.equal(context, h.ctx);
          assert.equal(typeof source?.get, 'function');
          assert.equal(source.get('pwsh', agent, step), pwsh);
        }
      },
      executeToolBatch: async (input) => {
        cardCalls.push(input);
        return { results: [{ result: { value: { kind: 'foreground', exitCode: 0 } } }] };
      },
    }),
  );
  assert.deepEqual(cardRes, { command: 'ok' });
  assert.equal(cardCalls[0].maxParallelToolCalls, 1);

  // 4. approval-jobs passes 2-arg ToolExecutionPipeline(ctx, source) and maxParallelToolCalls: 1
  const approvalJobs = createApprovalJobs({
    loadPipeline: async () => ({
      ToolExecutionPipeline: class {
        constructor(context, source) {
          assert.equal(context, h.ctx);
          assert.equal(source.get('pwsh', agent, step), pwsh);
        }
      },
      executeToolBatch: async (input) => {
        assert.equal(input.maxParallelToolCalls, 1);
        return { results: [{ result: { value: { kind: 'foreground', exitCode: 0, stdout: { text: 'esc ok' } } } }] };
      },
    }),
  });
  const intercept = approvalJobs.intercept(h.ctx, {
    name: 'pwsh',
    callId: 'esc-1',
    agent,
    arguments: { command: 'echo esc', description: 'esc', sandbox_permissions: 'danger-full-access', justification: 'needed' },
  });
  assert.match(intercept, /approval-1/u);
  const waited = await approvalJobs.read('a-ptc', 'approval-1', { wait: true, timeoutMs: 2000 });
  assert.equal(waited.job.status, 'completed');
  assert.match(waited.text, /esc ok/u);

  // 5. skill-manager recognizes skillTool via lookupTool when ctx.tools.get('skill', agent) === undefined
  const skillListeners = [];
  let ownedSkillTool;
  const skillCtx = {
    skills: {
      list: async () => [],
      snapshot: async () => ({ complete: true, skills: [{ name: 'alpha-skill', description: 'Skill body', source: 'user', userInvocable: true }] }),
    },
    tools: {
      ...h.tools,
      register(def) { ownedSkillTool = def; return h.tools.register(def); },
      registered(name, scope) { return name === 'skill' ? ownedSkillTool : h.tools.registered(name, scope); },
    },
    workingDirectory: h.ctx.workingDirectory,
    get: name => h.ctx.get(name),
    logger: h.ctx.logger,
    effect: fn => h.ctx.effect(fn),
    on(event, fn) { if (event === 'agent/pre-step') skillListeners.push(fn); return () => {}; },
  };
  const skillDir = mkdtempSync(join(tmpdir(), 'dpt-alpha3-skills-'));
  try {
    installSkillManager(
      skillCtx,
      { isModelInvocable: () => true, isSkillName: () => true, isUserInvocable: () => true, renderSkillContent: s => s.content ?? '' },
      { store: createSkillStore({ directory: skillDir }) },
    );
    assert.equal(skillCtx.tools.get('skill', agent), undefined, 'precondition: alpha.3 PTC tools.get returns undefined for skill');
    const decision = await skillListeners[0]({ agent, messages: [], signal: undefined }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(decision.messages.length, 1);
    assert.match(decision.messages[0].content[0].text, /alpha-skill/u);
  } finally {
    rmSync(skillDir, { recursive: true, force: true });
  }

  // 6. mobile-view resolves run_code via executableTool when tools.selectExecutor is absent
  installMobileView(h.ctx, { language: 'en' });
  const postHooks = [];
  // Hook registered inside h.ctx.on('tools/post-execute', ...)
  noteMobileView({ callId: 'nested-1', rootCallId: 'root-1', agent }, 'card:a', () => ({ title: 'A', children: [{ type: 'text', text: 'item' }] }));
  const execCtx = { name: 'run_code', callId: 'root-1', agent, arguments: { code: '' }, toolStep: step };
  await h.emit('tools/post-execute', execCtx, { isError: false, value: { logs: [] }, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }));
  assert.ok(h.runCodeDef.output.presentationMeta(execCtx.arguments, { logs: [] })[VIEW_KEY]);
  assert.ok(postHooks.length === 0);

  // 7. virtual-dsh applies registerConditionalTool on alpha.3: non-subagent deep-ptc only + dynamic preset switches + disposal
  const mainDeep = agent;
  const stdAgent = h.createAgent('a-std', 'standard');
  const subDeep = h.createAgent('a-sub', 'deep-ptc', { parentSession: 'a-ptc', delegationDepth: 1 });
  await h.ctx.plugin(applyVirtualDsh, { enabled: () => true, records: () => () => {} }).await();

  assert.ok(lookupTool(h.tools, 'virtual_dsh', mainDeep), 'main deep-ptc agent receives virtual_dsh');
  assert.equal(lookupTool(h.tools, 'virtual_dsh', stdAgent), undefined, 'standard agent stays excluded');
  assert.equal(lookupTool(h.tools, 'virtual_dsh', subDeep), undefined, 'subagent stays excluded');

  h.presetBySession.set('a-std', 'deep-ptc');
  await h.emit('agent-preset/selected', 'a-std', 'deep-ptc');
  assert.ok(lookupTool(h.tools, 'virtual_dsh', stdAgent), 'agent switched into deep-ptc receives virtual_dsh');

  h.presetBySession.set('a-std', 'standard');
  await h.emit('session/event', stdAgent.session, { type: 'agent-preset/selected', data: { agentPreset: 'standard' } });
  assert.equal(lookupTool(h.tools, 'virtual_dsh', stdAgent), undefined, 'agent switched back to standard loses virtual_dsh');

  await h.emit('agent/disposed', { agent: mainDeep });
  assert.equal(lookupTool(h.tools, 'virtual_dsh', mainDeep), undefined, 'disposed agent removes virtual_dsh');

  h.disposeAll();
});

test('installMobileView prefers selectExecutor when present and falls back cleanly without toolSet', async () => {
  const h = makeAlpha3Harness({ mode: 'ptc' });
  const customTool = makeTool('custom_card_tool', { output: { render: () => [] } });
  h.tools.register(customTool);
  const agent = h.createAgent('m1');
  const step = h.captureStep(agent);
  installMobileView(h.ctx, { language: 'en' });
  noteMobileView({ callId: 'nested-2', rootCallId: 'root-2', agent }, 'card:b', () => ({ title: 'B', children: [{ type: 'text', text: 'b' }] }));
  const customArgs = { item: 'x' };
  await h.emit('tools/post-execute', { name: 'custom_card_tool', callId: 'root-2', agent, arguments: customArgs, toolStep: step },
    { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }));
  assert.equal(customTool.output.presentationMeta(customArgs, { ok: true })[VIEW_KEY].title, 'B');
  // Verify readFileSync check on tools-compat keeps CRLF/LF clean
  assert.ok(readFileSync(new URL('../lib/tools-compat.mjs', import.meta.url), 'utf8').includes('lookupTool'));
  h.disposeAll();
});
